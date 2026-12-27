'use strict';

// Haven <-> discord-translate-bot (Cloudflare Worker) authenticated proxy.
// Reuses the shared Worker's Gemini two-tier routing, multi-key failover,
// rate limits, and D1 user_prefs (keyed by Discord user ID / oidc_subject).

const express = require('express');

const MAX_INPUT = 4000;
const UPSTREAM_TIMEOUT_MS = 22_000;
const CONTEXT_WINDOW_MS = 10 * 60 * 1000;
const MAX_CONTEXT_ROWS = 6;

const INTERNAL_LINE_RE = /^(?:ferry-gif:|sticker:|e2e-file:|\/uploads\/[^\s]+$)/i;

function extractBearer(req) {
  const auth = req.headers.authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return m ? m[1] : '';
}

function getConfig() {
  const baseUrl = String(process.env.HAVEN_TRANSLATE_URL || '').trim().replace(/\/+$/, '');
  const secret = String(process.env.HAVEN_TRANSLATE_SECRET || '').trim();
  const guildId = String(process.env.HAVEN_DISCORD_GUILD_ID || 'haven').trim() || 'haven';
  return { baseUrl, secret, guildId };
}

function cleanMessageForTranslate(rawContent, title) {
  const lines = String(rawContent || '')
    .split('\n')
    .filter((line) => {
      const t = line.trim();
      if (!t) return true;
      return !INTERNAL_LINE_RE.test(t);
    });
  const body = lines.join('\n').trim();
  const cleanTitle = String(title || '').trim();
  if (cleanTitle && body) return `${cleanTitle}\n\n${body}`;
  return cleanTitle || body;
}

function parseSqlDateMs(raw) {
  if (!raw) return NaN;
  const s = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(s)) {
    return Date.parse(s.replace(' ', 'T') + 'Z');
  }
  return Date.parse(s);
}

function speakerKeyForRow(row) {
  if (row.user_id) return `u:${row.user_id}`;
  if (row.webhook_username) return `w:${row.webhook_username}`;
  return `a:${row.id}`;
}

function buildHavenContext(db, targetMsg) {
  const targetMs = parseSqlDateMs(targetMsg.created_at);
  const recent = db.prepare(`
    SELECT id, user_id, webhook_username, content, created_at, reply_to, is_archived
    FROM messages
    WHERE channel_id = ?
      AND COALESCE(thread_id, 0) = COALESCE(?, 0)
      AND id < ?
      AND is_archived = 0
    ORDER BY id DESC
    LIMIT 18
  `).all(targetMsg.channel_id, targetMsg.thread_id || null, targetMsg.id);

  let parentRow = null;
  if (targetMsg.reply_to) {
    parentRow = db.prepare(`
      SELECT id, user_id, webhook_username, content, created_at, reply_to, is_archived
      FROM messages
      WHERE id = ? AND channel_id = ? AND is_archived = 0
    `).get(targetMsg.reply_to, targetMsg.channel_id);
  }

  const valid = new Map();
  const consider = (row, allowOld) => {
    if (!row || row.id >= targetMsg.id || valid.has(row.id)) return;
    const text = cleanMessageForTranslate(row.content, '');
    if (!text) return;
    if (!allowOld && Number.isFinite(targetMs)) {
      const rowMs = parseSqlDateMs(row.created_at);
      if (Number.isFinite(rowMs)) {
        const age = targetMs - rowMs;
        if (age < 0 || age > CONTEXT_WINDOW_MS) return;
      }
    }
    const chars = Array.from(text);
    const clipped = chars.length <= 240 ? text : chars.slice(0, 240).join('');
    valid.set(row.id, { row, text: clipped });
  };

  for (const r of recent) consider(r, parentRow && r.id === parentRow.id);
  if (parentRow) consider(parentRow, true);

  const sorted = [...valid.values()].sort((a, b) => a.row.id - b.row.id);
  const rows = sorted.slice(-MAX_CONTEXT_ROWS);
  const parentEntry = parentRow ? valid.get(parentRow.id) : null;
  if (parentEntry && !rows.includes(parentEntry)) {
    if (rows.length >= MAX_CONTEXT_ROWS) rows.splice(0, 1, parentEntry);
    else rows.unshift(parentEntry);
  }

  const idMap = new Map(rows.map((entry, idx) => [entry.row.id, `m${idx + 1}`]));
  const speakers = new Map();
  const letterFor = (row) => {
    const key = speakerKeyForRow(row);
    if (!speakers.has(key)) {
      const code = Math.min(90, 65 + speakers.size);
      speakers.set(key, String.fromCharCode(code));
    }
    return speakers.get(key);
  };

  const candidates = rows.map(({ row, text }) => {
    const replyRef = row.reply_to ? idMap.get(row.reply_to) : undefined;
    return {
      id: idMap.get(row.id),
      speaker: letterFor(row),
      text,
      ...(replyRef && { reply_to: replyRef }),
    };
  });

  const currentSpeaker = letterFor(targetMsg);
  const currentReply = targetMsg.reply_to ? idMap.get(targetMsg.reply_to) : undefined;
  return { candidates, speaker: currentSpeaker, replyTo: currentReply };
}

function registerTranslateRoutes({ app, getDb, verifyToken }) {
  const resolveDb = typeof getDb === 'function' ? getDb : () => require('./database').getDb();
  const jsonBody = express.json({ limit: '32kb' });

  function requireUser(req, res) {
    const token = extractBearer(req);
    const user = token ? verifyToken(token) : null;
    if (!user || !user.id) {
      res.status(401).json({ error: 'Unauthorized' });
      return null;
    }
    const db = resolveDb();
    const row = db.prepare('SELECT id, is_admin, oidc_subject FROM users WHERE id = ?').get(user.id);
    if (!row) {
      res.status(401).json({ error: 'Unauthorized' });
      return null;
    }
    return {
      id: row.id,
      isAdmin: !!row.is_admin,
      translateUserId: (row.oidc_subject && String(row.oidc_subject).trim()) || `haven:${row.id}`,
    };
  }

  function loadAccessibleMessage(messageId, user) {
    const db = resolveDb();
    const id = parseInt(messageId, 10);
    if (!Number.isInteger(id) || id <= 0) return { error: 'Invalid messageId', status: 400 };
    const msg = db.prepare(`
      SELECT m.id, m.channel_id, m.thread_id, m.user_id, m.webhook_username,
             m.content, m.title, m.created_at, m.reply_to, m.is_archived,
             c.is_dm, c.is_private
      FROM messages m
      JOIN channels c ON c.id = m.channel_id
      WHERE m.id = ?
    `).get(id);
    if (!msg || msg.is_archived) return { error: 'Message not found', status: 404 };
    const isMember = !!db.prepare(
      'SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?'
    ).get(msg.channel_id, user.id);
    if (msg.is_dm) {
      if (!isMember) return { error: 'Forbidden', status: 403 };
    } else if (msg.is_private && !isMember && !user.isAdmin) {
      return { error: 'Forbidden', status: 403 };
    } else if (!isMember && !user.isAdmin) {
      return { error: 'Forbidden', status: 403 };
    }
    return { msg };
  }

  async function callWorker(path, method, payload) {
    const { baseUrl, secret } = getConfig();
    if (!baseUrl || !secret) {
      return { status: 503, body: { error: 'Translation service is not configured.' } };
    }
    try {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        redirect: 'manual',
        headers: {
          Authorization: `Bearer ${secret}`,
          ...(payload !== undefined && { 'Content-Type': 'application/json' }),
          'User-Agent': 'HavenTranslateProxy/1.0',
        },
        ...(payload !== undefined && { body: JSON.stringify(payload) }),
      });
      const text = await res.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = { error: 'Invalid upstream translation response.' };
      }
      return { status: res.status, body };
    } catch (err) {
      console.warn('[haven-translate] upstream error:', err && err.message ? err.message : err);
      return { status: 502, body: { error: 'Translation service unavailable, please retry.' } };
    }
  }

  app.get('/api/translate/language', async (req, res) => {
    const user = requireUser(req, res);
    if (!user) return;
    const qs = new URLSearchParams({ userId: user.translateUserId }).toString();
    const out = await callWorker(`/haven/language?${qs}`, 'GET');
    res.status(out.status).json(out.body);
  });

  app.post('/api/translate/language', jsonBody, async (req, res) => {
    const user = requireUser(req, res);
    if (!user) return;
    const lang = typeof req.body?.lang === 'string' ? req.body.lang.trim().slice(0, 30) : '';
    if (!lang) return res.status(400).json({ error: 'Please specify a language.' });
    const out = await callWorker('/haven/language', 'POST', {
      userId: user.translateUserId,
      lang,
    });
    res.status(out.status).json(out.body);
  });

  app.post('/api/translate/message', jsonBody, async (req, res) => {
    const user = requireUser(req, res);
    if (!user) return;
    const { guildId } = getConfig();
    const target = typeof req.body?.target === 'string' ? req.body.target.trim().slice(0, 30) : '';
    let text = '';
    let contextPayload = {};

    if (req.body?.messageId !== undefined && req.body?.messageId !== null && req.body?.messageId !== '') {
      const loaded = loadAccessibleMessage(req.body.messageId, user);
      if (loaded.error) return res.status(loaded.status).json({ error: loaded.error });
      text = cleanMessageForTranslate(loaded.msg.content, loaded.msg.title);
      if (!text && typeof req.body?.text === 'string') {
        text = cleanMessageForTranslate(req.body.text, '');
      }
      if (!target) {
        const ctxInfo = buildHavenContext(resolveDb(), loaded.msg);
        if (ctxInfo.candidates.length) {
          contextPayload = {
            context: ctxInfo.candidates,
            speaker: ctxInfo.speaker,
            ...(ctxInfo.replyTo && { replyTo: ctxInfo.replyTo }),
          };
        }
      }
    } else if (typeof req.body?.text === 'string') {
      text = cleanMessageForTranslate(req.body.text, '');
    }

    text = Array.from(text).slice(0, MAX_INPUT).join('').trim();
    if (!text) return res.status(400).json({ error: 'No text to translate.' });

    const out = await callWorker('/haven/translate', 'POST', {
      userId: user.translateUserId,
      guildId,
      text,
      ...(target && { target }),
      ...contextPayload,
    });
    res.status(out.status).json(out.body);
  });

  app.post('/api/translate/reply', jsonBody, async (req, res) => {
    const user = requireUser(req, res);
    if (!user) return;
    const { guildId } = getConfig();
    const replyText = typeof req.body?.text === 'string'
      ? Array.from(req.body.text).slice(0, MAX_INPUT).join('').trim()
      : '';
    if (!replyText) return res.status(400).json({ error: 'Please type your reply first.' });

    let context = typeof req.body?.context === 'string'
      ? Array.from(req.body.context).slice(0, MAX_INPUT).join('').trim()
      : '';
    if (!context && req.body?.messageId) {
      const loaded = loadAccessibleMessage(req.body.messageId, user);
      if (!loaded.error) {
        context = cleanMessageForTranslate(loaded.msg.content, loaded.msg.title);
      }
    }
    const lang = typeof req.body?.lang === 'string' ? req.body.lang.trim().slice(0, 30) : '';
    if (!context && !lang) {
      return res.status(400).json({ error: 'Please specify a target language or original message.' });
    }

    const out = await callWorker('/haven/reply', 'POST', {
      userId: user.translateUserId,
      guildId,
      text: replyText,
      context,
      lang,
    });
    res.status(out.status).json(out.body);
  });

  app.post('/api/translate/draft', jsonBody, async (req, res) => {
    const user = requireUser(req, res);
    if (!user) return;
    const { guildId } = getConfig();
    const text = typeof req.body?.text === 'string'
      ? Array.from(req.body.text).slice(0, MAX_INPUT).join('').trim()
      : '';
    if (!text) return res.status(400).json({ error: 'No text to translate.' });

    const target = typeof req.body?.target === 'string' ? req.body.target.trim().slice(0, 30) : '';
    const out = await callWorker('/haven/draft', 'POST', {
      userId: user.translateUserId,
      guildId,
      text,
      ...(target && { target }),
    });
    res.status(out.status).json(out.body);
  });
}

module.exports = registerTranslateRoutes;
