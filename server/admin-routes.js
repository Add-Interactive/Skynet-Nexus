// server/admin-routes.js
// All /api/admin/* routes. Every route here requires an authenticated user with role='admin'
// or role='editor' (editors get most read + some write; admins get everything).

const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const crypto = require('crypto');
const express = require('express');
const db = require('./db');
const { hashPassword, isValidPassword, isValidDisplayName, isValidEmail } = require('./auth');
const { DATA_DIR } = require('./storage');
const security = require('./security');
const threatIntel = require('./threat-intel');

const ROOT = path.resolve(__dirname, '..');
const TMP_DIR = path.join(ROOT, '.tmp');
const PUBLISH_SCRIPT = path.join(ROOT, 'newsroom', 'publish.js');

const CHANNELS = require('./channels').PUBLISH_IDS;
const scheduler = require('./scheduler');
const analytics = require('./analytics');
const ADMIN_ROLES = new Set(['admin', 'editor']);
const FULL_ADMIN_ROLES = new Set(['admin']);

// Multi-role support (2026-10-05): users may hold several roles and get the
// union of their features. db.getUserRoles falls back to the legacy role column.
function userRoles(user) {
  if (!user) return [];
  if (Array.isArray(user.roles) && user.roles.length) return user.roles;
  try { return db.getUserRoles(user.id); } catch (e) { return user.role ? [user.role] : []; }
}
function hasAnyRole(user, roleSet) {
  return userRoles(user).some(r => roleSet.has(r));
}

function requireAdminRole(req, res, next) {
  if (!req.session || !req.session.userId) return res.status(401).json({ error: 'unauthorized' });
  const user = db.findUserById(req.session.userId);
  if (!user || !hasAnyRole(user, ADMIN_ROLES)) {
    return res.status(403).json({ error: 'forbidden' });
  }
  req.adminUser = user;
  next();
}

function requireFullAdmin(req, res, next) {
  if (!req.adminUser || !hasAnyRole(req.adminUser, FULL_ADMIN_ROLES)) {
    return res.status(403).json({ error: 'admin-only action' });
  }
  next();
}

function logAction(userId, action, targetKind, targetId, meta, ipAddress) {
  try { db.createAdminAction({ userId, action, targetKind, targetId, meta, ipAddress }); }
  catch (e) { console.warn('[admin] audit log failed:', e.message); }
}

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim();
  const ra = req.socket && req.socket.remoteAddress;
  return (ra || 'unknown').toString().trim();
}

// Read the manifest safely.
function readManifest() {
  try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'manifest.json'), 'utf8')); }
  catch (e) { return { articles: [] }; }
}

// Run newsroom/publish.js with a JSON file argument.
function publishArticleFile(absJsonPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [PUBLISH_SCRIPT, '--file', absJsonPath], {
      cwd: ROOT,
      windowsHide: true,
      // Point the publisher at the persistent data dir so runtime-published
      // articles land on the volume (and survive redeploys), not the image.
      env: Object.assign({}, process.env, { SKYNET_DATA_DIR: DATA_DIR })
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', code => {
      resolve({ code, stdout, stderr });
    });
  });
}

const router = express.Router();

// Every admin route requires the admin/editor role.
// POST /api/admin/bootstrap-admin — creates the FIRST admin when none exist,
// or lets an existing admin promote/create others.
// Registered BEFORE router.use(requireAdminRole) so the zero-admin case works.
router.post('/bootstrap-admin', async (req, res, next) => {
  // Count existing admins (legacy role column + user_roles table)
  let adminCount = 0;
  try {
    const r1 = db.db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'admin'").get();
    adminCount += (r1 && r1.c) || 0;
  } catch (e) { /* query failed */ }
  try {
    const r2 = db.db.prepare("SELECT COUNT(*) AS c FROM user_roles WHERE role = 'admin'").get();
    adminCount += (r2 && r2.c) || 0;
  } catch (e) { /* no user_roles table */ }

  if (adminCount > 0) {
    // Admins exist — require admin role like all other admin routes
    return requireAdminRole(req, res, () => bootstrapHandler(req, res));
  }
  // Zero admins — allow bootstrap without auth
  return bootstrapHandler(req, res);
});

async function bootstrapHandler(req, res) {
  const email = String((req.body && req.body.email) || '').trim().toLowerCase();
  const password = String((req.body && req.body.password) || '');
  const displayName = String((req.body && req.body.displayName) || 'Admin').trim();
  if (!isValidEmail(email)) return res.status(400).json({ error: 'valid email required.' });
  if (!isValidPassword(password)) return res.status(400).json({ error: 'password >= 8 chars.' });
  if (!isValidDisplayName(displayName)) return res.status(400).json({ error: 'display name 2-40 chars.' });

  const actorId = req.adminUser ? req.adminUser.id : null;

  const existing = db.findUserByEmail(email);
  if (existing) {
    const promoted = db.setUserRole(existing.id, 'admin');
    if (actorId) logAction(actorId, 'user.role.set', 'user', existing.id, { role: 'admin', via: 'bootstrap' });
    return res.json({ ok: true, user: promoted, note: 'existing user promoted' });
  }

  const hash = await hashPassword(password);
  const user = db.createUser({ email, displayName, passwordHash: hash, avatarColor: '#00e5ff' });
  db.setUserRole(user.id, 'admin');
  if (actorId) logAction(actorId, 'user.create', 'user', user.id, { email, role: 'admin' });
  res.status(201).json({ ok: true, user: db.findUserById(user.id) });
}

// NEXUS SHIELD Security Team — patrol agent ingestion (machine-to-machine).
// Key-guarded via NEWSROOM_API_KEY (x-newsroom-key), registered BEFORE
// requireAdminRole so Gizmo's patrol agents can POST without a session.
require('./security-team').registerPatrolRoutes(router);

router.use(requireAdminRole);

// -------------------- DASHBOARD --------------------

router.get('/overview', (req, res) => {
  const manifest = readManifest();
  const articles = manifest.articles || [];
  const perChannel = { ai: 0, space: 0, robotics: 0, biotech: 0, quantum: 0, climate: 0, engineering: 0, math: 0, cyber: 0, gaming: 0, music: 0, stem: 0, play: 0 };
  const today = new Date().toISOString().slice(0, 10);
  let todayCount = 0;
  for (const a of articles) {
    if (perChannel[a.cat] != null) perChannel[a.cat]++;
    if ((a.date || '').slice(0, 10) === today) todayCount++;
  }
  const subs = db.countSubmissionsByStatus();
  res.json({
    now: new Date().toISOString(),
    role: req.adminUser.role,
    articles: {
      total: articles.length,
      today: todayCount,
      perChannel
    },
    submissions: subs,
    users: {
      total: db.countUsers(),
      newsletter: db.countNewsletter()
    },
    staff: {
      total: db.listStaff().length
    },
    queue: {
      draft: db.listQueuedStories({ status: 'draft', limit: 1000 }).length,
      approved: db.listQueuedStories({ status: 'approved', limit: 1000 }).length,
      published: db.listQueuedStories({ status: 'published', limit: 1000 }).length,
      rejected: db.listQueuedStories({ status: 'rejected', limit: 1000 }).length
    },
    social: db.countSocialDraftsByStatus(),
    questions: {
      pending: db.listQuestions({ status: 'pending' }).questions.length,
      approved: db.listQuestions({ status: 'approved' }).questions.length
    },
    editions: buildEditionPipeline(today, articles)
  });
});

// Edition pipeline: for each daily edition, how many of the 13 channel drafts
// are filed/approved/published today, plus the drop time.
function buildEditionPipeline(today, manifestArticles) {
  const defs = [
    { key: 'morning', label: 'Morning Edition', drop: '7:15 AM' },
    { key: 'midday', label: 'Midday Edition', drop: '2:15 PM' },
    { key: 'evening', label: 'Evening Edition', drop: '6:15 PM' }
  ];
  const channels = ['ai','space','robotics','biotech','quantum','climate','engineering','math','cyber','gaming','music','stem','play'];
  return defs.map(function (d) {
    const filed = {};
    // 1. Queued stories (draft/approved) for today
    const stories = db.listQueuedStories({ status: 'approved', limit: 1000 })
      .concat(db.listQueuedStories({ status: 'draft', limit: 1000 }));
    stories.forEach(function (s) {
      let payload = s.payload || {};
      if (typeof payload === 'string') { try { payload = JSON.parse(payload); } catch (e) { payload = {}; } }
      const date = String(payload.date || '').slice(0, 10);
      if (s.edition !== d.key || date !== today) return;
      if (s.channel) filed[s.channel] = s.status;
    });
    // 2. Published articles in the manifest for today (queue clears on publish)
    (manifestArticles || []).forEach(function (a) {
      if (a.edition !== d.key || String(a.date || '').slice(0, 10) !== today) return;
      if (a.cat && !filed[a.cat]) filed[a.cat] = 'published';
    });
    const missing = channels.filter(function (c) { return !filed[c]; });
    const nPublished = Object.keys(filed).filter(function (c) { return filed[c] === 'published'; }).length;
    return {
      key: d.key, label: d.label, drop: d.drop,
      expected: channels.length,
      filed: Object.keys(filed).length,
      published: nPublished,
      channels: filed,
      missing: missing
    };
  });
}

// -------------------- STAFF (correspondents + editors) --------------------

router.get('/staff', (req, res) => {
  res.json({ staff: db.listStaff() });
});

router.post('/staff', requireFullAdmin, (req, res) => {
  const b = req.body || {};
  const slug = String(b.slug || '').trim().toLowerCase();
  const kind = b.kind === 'human' ? 'human' : 'agent';
  const displayName = String(b.displayName || '').trim();
  const role = String(b.role || '').trim();
  if (!slug || !/^[a-z0-9][a-z0-9-]{1,40}$/.test(slug)) return res.status(400).json({ error: 'slug must be lowercase kebab.' });
  if (!displayName || displayName.length > 60) return res.status(400).json({ error: 'displayName 1-60 chars.' });
  if (!role) return res.status(400).json({ error: 'role is required.' });
  if (db.findStaffBySlug(slug)) return res.status(409).json({ error: 'slug already used.' });
  const staff = db.createStaff({
    slug, kind, displayName, role,
    channel: b.channel || null,
    byline: b.byline || null,
    avatarEmoji: b.avatarEmoji || null,
    accentColor: b.accentColor || null,
    bio: b.bio || null,
    promptPath: b.promptPath || null,
    linkedUserId: b.linkedUserId || null
  });
  logAction(req.adminUser.id, 'staff.create', 'staff', staff.id, { slug: staff.slug });
  res.status(201).json({ staff });
});

router.patch('/staff/:id', requireFullAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'bad id' });
  const current = db.findStaffById(id);
  if (!current) return res.status(404).json({ error: 'not found' });
  const b = req.body || {};
  const staff = db.updateStaff({
    id,
    displayName: b.displayName ?? null,
    role: b.role ?? null,
    byline: b.byline ?? null,
    avatarEmoji: b.avatarEmoji ?? null,
    accentColor: b.accentColor ?? null,
    status: b.status ?? null,
    bio: b.bio ?? null,
    promptPath: b.promptPath ?? null
  });
  logAction(req.adminUser.id, 'staff.update', 'staff', id, b);
  res.json({ staff });
});

router.get('/staff/:id', (req, res) => {
  const id = Number(req.params.id);
  const staff = db.findStaffById(id);
  if (!staff) return res.status(404).json({ error: 'not found' });
  const tasks = db.listAgentTasksByStaff(id, { limit: 20 });
  const messages = db.listAgentMessages(id, { limit: 50 });
  res.json({ staff, tasks, messages });
});

// -------------------- AGENT CHAT + TASKING --------------------

router.get('/staff/:id/messages', (req, res) => {
  const id = Number(req.params.id);
  if (!db.findStaffById(id)) return res.status(404).json({ error: 'not found' });
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
  const offset = Math.max(0, Number(req.query.offset) || 0);
  res.json({ messages: db.listAgentMessages(id, { limit, offset }) });
});

router.post('/staff/:id/messages', (req, res) => {
  const id = Number(req.params.id);
  const staff = db.findStaffById(id);
  if (!staff) return res.status(404).json({ error: 'not found' });
  const body = String((req.body && req.body.body) || '').trim();
  if (!body) return res.status(400).json({ error: 'body required' });
  if (body.length > 8000) return res.status(400).json({ error: 'message too long (max 8000).' });
  const taskId = req.body && req.body.taskId ? Number(req.body.taskId) : null;
  const message = db.createAgentMessage({
    staffId: id, author: 'admin', authorUserId: req.adminUser.id,
    body, taskId: Number.isInteger(taskId) ? taskId : null
  });
  logAction(req.adminUser.id, 'agent.message', 'staff', id, { taskId, len: body.length });
  res.status(201).json({ message });
});

router.get('/staff/:id/tasks', (req, res) => {
  const id = Number(req.params.id);
  if (!db.findStaffById(id)) return res.status(404).json({ error: 'not found' });
  res.json({ tasks: db.listAgentTasksByStaff(id, { limit: 100 }) });
});

// ---------- Correspondent story sources (per-agent, admin-adjustable) ----------
router.get('/staff/:id/sources', (req, res) => {
  const id = Number(req.params.id);
  if (!db.findStaffById(id)) return res.status(404).json({ error: 'not found' });
  res.json({ sources: db.listSourcesByStaff(id) });
});

router.post('/staff/:id/sources', (req, res) => {
  const id = Number(req.params.id);
  if (!db.findStaffById(id)) return res.status(404).json({ error: 'not found' });
  const b = req.body || {};
  const type = String(b.type || '').trim();
  if (!['rss', 'site', 'search'].includes(type)) return res.status(400).json({ error: 'type must be rss, site, or search' });
  if (type === 'search' && !String(b.query || '').trim()) return res.status(400).json({ error: 'search sources need a query' });
  if (type !== 'search' && !String(b.url || '').trim()) return res.status(400).json({ error: 'rss/site sources need a url' });
  const created = db.createSource({
    staffId: id, type,
    url: String(b.url || '').trim() || null,
    query: String(b.query || '').trim() || null,
    label: String(b.label || '').trim() || null,
    notes: String(b.notes || '').trim() || null,
    priority: b.priority != null ? Math.max(1, Math.min(10, Number(b.priority) || 5)) : 5,
    enabled: b.enabled === undefined ? true : !!b.enabled
  });
  logAction(req.adminUser.id, 'source.create', 'source', created.id, { staffId: id, type });
  res.json({ source: created });
});

router.patch('/sources/:sourceId', (req, res) => {
  const sourceId = Number(req.params.sourceId);
  const existing = db.findSource(sourceId);
  if (!existing) return res.status(404).json({ error: 'not found' });
  const b = req.body || {};
  if (b.type !== undefined && !['rss', 'site', 'search'].includes(String(b.type))) {
    return res.status(400).json({ error: 'type must be rss, site, or search' });
  }
  const updated = db.updateSource({
    id: sourceId,
    type: b.type !== undefined ? String(b.type).trim() : undefined,
    url: b.url !== undefined ? (String(b.url).trim() || null) : undefined,
    query: b.query !== undefined ? (String(b.query).trim() || null) : undefined,
    label: b.label !== undefined ? (String(b.label).trim() || null) : undefined,
    notes: b.notes !== undefined ? (String(b.notes).trim() || null) : undefined,
    priority: b.priority !== undefined ? Math.max(1, Math.min(10, Number(b.priority) || 5)) : undefined,
    enabled: b.enabled !== undefined ? !!b.enabled : undefined
  });
  logAction(req.adminUser.id, 'source.update', 'source', sourceId, { enabled: updated.enabled });
  res.json({ source: updated });
});

router.delete('/sources/:sourceId', (req, res) => {
  const sourceId = Number(req.params.sourceId);
  if (!db.findSource(sourceId)) return res.status(404).json({ error: 'not found' });
  db.deleteSource(sourceId);
  logAction(req.adminUser.id, 'source.delete', 'source', sourceId, {});
  res.json({ ok: true, deleted: sourceId });
});

router.post('/staff/:id/tasks', (req, res) => {
  const id = Number(req.params.id);
  const staff = db.findStaffById(id);
  if (!staff) return res.status(404).json({ error: 'not found' });
  const b = req.body || {};
  const title = String(b.title || '').trim();
  const instructions = String(b.instructions || '').trim();
  const priority = ['low', 'normal', 'high', 'urgent'].includes(b.priority) ? b.priority : 'normal';
  const submissionId = b.submissionId ? Number(b.submissionId) : null;
  if (!title || title.length > 200) return res.status(400).json({ error: 'title 1-200 chars.' });
  if (!instructions || instructions.length > 8000) return res.status(400).json({ error: 'instructions 1-8000 chars.' });
  const task = db.createAgentTask({
    staffId: id, createdBy: req.adminUser.id,
    title, instructions, priority, submissionId
  });
  db.createAgentMessage({
    staffId: id, author: 'system', authorUserId: req.adminUser.id,
    body: `**New task assigned** \u00b7 priority: ${priority}\n\n**${title}**\n\n${instructions}`,
    taskId: task.id
  });
  logAction(req.adminUser.id, 'agent.task.create', 'task', task.id, { staffId: id, title, priority });
  res.status(201).json({ task });
});

router.patch('/tasks/:id', (req, res) => {
  const id = Number(req.params.id);
  const task = db.findAgentTask(id);
  if (!task) return res.status(404).json({ error: 'not found' });
  const status = ['pending', 'in_progress', 'delivered', 'cancelled'].includes(req.body.status) ? req.body.status : null;
  const resultingQueuedStoryId = req.body.resultingQueuedStoryId ? Number(req.body.resultingQueuedStoryId) : null;
  const deliveredAt = status === 'delivered' ? new Date().toISOString() : null;
  const updated = db.updateAgentTask({ id, status, resultingQueuedStoryId, deliveredAt });
  logAction(req.adminUser.id, 'agent.task.update', 'task', id, { status });
  res.json({ task: updated });
});

router.get('/tasks/pending', (req, res) => {
  res.json({ tasks: db.listPendingAgentTasks() });
});

// -------------------- SUBMISSIONS (reader story tips) --------------------

router.get('/submissions', (req, res) => {
  const status = ['pending', 'approved', 'rejected', 'assigned', 'published'].includes(req.query.status) ? req.query.status : null;
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  const offset = Math.max(0, Number(req.query.offset) || 0);
  const subs = db.listSubmissions({ status, limit, offset });
  res.json({ submissions: subs, counts: db.countSubmissionsByStatus() });
});

router.get('/submissions/:id', (req, res) => {
  const id = Number(req.params.id);
  const sub = db.findSubmission(id);
  if (!sub) return res.status(404).json({ error: 'not found' });
  res.json({ submission: sub });
});

// -------------------- Beta feedback: tester reports & ideas --------------------
router.get('/feedback', (req, res) => {
  const out = db.listFeedbackAdmin({
    type: req.query.type,
    status: req.query.status,
    limit: Math.min(Number(req.query.limit) || 100, 500),
    offset: Math.max(Number(req.query.offset) || 0, 0),
  });
  res.json(out);
});
router.patch('/feedback/:id', (req, res) => {
  const out = db.setFeedbackStatus(Number(req.params.id), req.body.status);
  if (!out) return res.status(404).json({ error: 'Feedback not found.' });
  logAction(req.adminUser.id, 'feedback.status', 'beta_feedback', Number(req.params.id), { status: req.body.status });
  res.json(out);
});

// -------------------- Weekend Lab polls --------------------
router.post('/polls', (req, res) => {
  try {
    const { title, opensAt, closesAt, options } = req.body || {};
    if (!title || !String(title).trim()) return res.status(400).json({ error: 'Title is required.' });
    if (!Array.isArray(options) || options.length < 2 || options.length > 8) {
      return res.status(400).json({ error: 'Provide 2 to 8 options.' });
    }
    for (const o of options) {
      if (!o.label || !String(o.label).trim()) return res.status(400).json({ error: 'Every option needs a label.' });
      if (!o.description || !String(o.description).trim()) return res.status(400).json({ error: 'Every option needs a description.' });
    }
    const poll = db.createPollWithOptions({
      title, opensAt: opensAt || new Date().toISOString(), closesAt: closesAt || null, options,
    });
    logAction(req.adminUser.id, 'poll.create', 'polls', poll.id, { title });
    res.status(201).json(db.getPollWithOptions(poll.id));
  } catch (err) {
    console.error('[admin/polls] create failed:', err.message);
    res.status(500).json({ error: 'Could not create poll.' });
  }
});
router.patch('/polls/:id', (req, res) => {
  const out = db.closePoll(Number(req.params.id));
  if (!out) return res.status(404).json({ error: 'Poll not found.' });
  logAction(req.adminUser.id, 'poll.close', 'polls', Number(req.params.id), {});
  res.json(out);
});
router.get('/polls/latest-closed', (req, res) => {
  res.json({ poll: db.getLatestClosedPoll() });
});

// -------------------- Ask the Correspondent: moderation --------------------
router.get('/questions', (req, res) => {
  const out = db.listQuestions({ status: req.query.status, channel: req.query.channel });
  if (out.error) return res.status(400).json({ error: out.error });
  res.json(out);
});
router.post('/questions/:id/approve', (req, res) => {
  const out = db.setQuestionStatus({ id: req.params.id, status: 'approved' });
  if (out.error) return res.status(404).json({ error: out.error });
  logAction(req.adminUser.id, 'question.approve', 'question', Number(req.params.id), null);
  res.json(out);
});
router.post('/questions/:id/reject', (req, res) => {
  const out = db.setQuestionStatus({ id: req.params.id, status: 'rejected' });
  if (out.error) return res.status(404).json({ error: out.error });
  logAction(req.adminUser.id, 'question.reject', 'question', Number(req.params.id), null);
  res.json(out);
});
router.post('/questions/:id/answer', (req, res) => {
  const out = db.answerQuestion({ id: req.params.id, answer: req.body.answer });
  if (out.error) return res.status(400).json({ error: out.error });
  logAction(req.adminUser.id, 'question.answer', 'question', Number(req.params.id), null);
  res.json(out);
});

router.patch('/submissions/:id', (req, res) => {
  const id = Number(req.params.id);
  const current = db.findSubmission(id);
  if (!current) return res.status(404).json({ error: 'not found' });
  const b = req.body || {};
  const status = ['pending', 'approved', 'rejected', 'assigned', 'published'].includes(b.status) ? b.status : null;
  const reviewNotes = typeof b.reviewNotes === 'string' ? b.reviewNotes.slice(0, 4000) : null;
  const assignedStaffId = b.assignedStaffId ? Number(b.assignedStaffId) : null;
  const reviewedAt = status ? new Date().toISOString() : null;
  const sub = db.updateSubmission({
    id, status, reviewNotes,
    reviewedBy: req.adminUser.id,
    assignedStaffId, reviewedAt
  });
  logAction(req.adminUser.id, `submission.${status || 'update'}`, 'submission', id, { status, assignedStaffId });
  res.json({ submission: sub });
});

// Convert a submission -> agent task in one call.
router.post('/submissions/:id/assign', (req, res) => {
  const id = Number(req.params.id);
  const sub = db.findSubmission(id);
  if (!sub) return res.status(404).json({ error: 'not found' });
  const staffId = Number(req.body.staffId);
  const staff = db.findStaffById(staffId);
  if (!staff) return res.status(400).json({ error: 'unknown staffId' });

  const title = `Reader tip: ${sub.title.slice(0, 160)}`;
  const instructions = [
    `A reader submitted a story tip for the **${sub.channel}** channel.`,
    ``,
    `**Title:** ${sub.title}`,
    `**Summary:** ${sub.summary}`,
    sub.body ? `**Body:**\n${sub.body}` : '',
    sub.sourceUrl ? `**Source:** ${sub.sourceUrl}` : '',
    ``,
    `Please verify, write a family-first article per your channel brief, and file to the draft queue for editorial review before publishing.`
  ].filter(Boolean).join('\n');

  const task = db.createAgentTask({
    staffId, createdBy: req.adminUser.id,
    title, instructions, priority: 'normal', submissionId: id
  });
  db.createAgentMessage({
    staffId, author: 'system', authorUserId: req.adminUser.id,
    body: `**Assigned reader submission #${sub.id}** \u2014 "${sub.title}"`,
    taskId: task.id
  });
  db.updateSubmission({
    id, status: 'assigned',
    reviewedBy: req.adminUser.id, reviewedAt: new Date().toISOString(),
    assignedStaffId: staffId
  });
  logAction(req.adminUser.id, 'submission.assign', 'submission', id, { staffId, taskId: task.id });
  res.status(201).json({ task, submission: db.findSubmission(id) });
});

// -------------------- DRAFT QUEUE + PUBLISH --------------------

router.get('/stories/queue', (req, res) => {
  const status = ['draft', 'approved', 'rejected', 'published'].includes(req.query.status) ? req.query.status : null;
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  const offset = Math.max(0, Number(req.query.offset) || 0);
  res.json({ stories: db.listQueuedStories({ status, limit, offset }) });
});

router.post('/stories/queue', (req, res) => {
  const b = req.body || {};
  const staffId = Number(b.staffId);
  const channel = String(b.channel || '').trim();
  const payload = b.payload;
  if (!db.findStaffById(staffId)) return res.status(400).json({ error: 'unknown staffId' });
  if (!CHANNELS.has(channel)) return res.status(400).json({ error: 'unknown channel' });
  if (!payload || typeof payload !== 'object') return res.status(400).json({ error: 'payload must be an object' });
  const story = db.createQueuedStory({
    staffId, channel, payload,
    status: b.status === 'approved' ? 'approved' : 'draft',
    submissionId: b.submissionId ? Number(b.submissionId) : null
  });
  logAction(req.adminUser.id, 'story.queue', 'story', story.id, { staffId, channel });
  res.status(201).json({ story });
});

router.delete('/stories/queue/clear-published', (req, res) => {
  try {
    const changes = db.clearPublishedStories();
    logAction(req.adminUser.id, 'story.queue.clear_published', 'story', null, { count: changes });
    res.json({ ok: true, cleared: changes });
  } catch (err) {
    res.status(500).json({ error: 'clear failed: ' + err.message });
  }
});

router.delete('/stories/queue/:id', (req, res) => {
  try {
    const id = Number(req.params.id);
    const current = db.findQueuedStory(id);
    if (!current) return res.status(404).json({ error: 'not found' });
    db.deleteQueuedStory(id);
    logAction(req.adminUser.id, 'story.queue.delete', 'story', id);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'delete failed: ' + err.message });
  }
});

router.patch('/stories/queue/:id', (req, res) => {
  const id = Number(req.params.id);
  const current = db.findQueuedStory(id);
  if (!current) return res.status(404).json({ error: 'not found' });
  const b = req.body || {};
  const status = ['draft', 'approved', 'rejected'].includes(b.status) ? b.status : null;
  const editorNotes = typeof b.editorNotes === 'string' ? b.editorNotes.slice(0, 4000) : null;
  const payload = b.payload && typeof b.payload === 'object' ? b.payload : null;
  const story = db.updateQueuedStory({ id, status, editorNotes, payload });
  logAction(req.adminUser.id, `story.${status || 'edit'}`, 'story', id, { status });
  res.json({ story });
});

router.post('/stories/queue/:id/publish', async (req, res) => {
  const id = Number(req.params.id);
  const current = db.findQueuedStory(id);
  if (!current) return res.status(404).json({ error: 'not found' });
  if (current.status === 'published') return res.status(400).json({ error: 'already published' });
  if (current.status === 'rejected') return res.status(400).json({ error: 'rejected story cannot be published' });

  const payload = current.payload;
  if (!payload || typeof payload !== 'object') return res.status(400).json({ error: 'no valid payload' });

  fs.mkdirSync(TMP_DIR, { recursive: true });
  const tmpFile = path.join(TMP_DIR, `admin-publish-${id}-${Date.now()}.json`);
  try {
    fs.writeFileSync(tmpFile, JSON.stringify(payload, null, 2));
  } catch (err) {
    return res.status(500).json({ error: 'temp write failed: ' + err.message });
  }

  try {
    const result = await publishArticleFile(tmpFile);
    if (result.code !== 0) {
      logAction(req.adminUser.id, 'story.publish.fail', 'story', id, { code: result.code, err: (result.stderr || '').slice(0, 400) });
      return res.status(400).json({
        error: 'publish rejected by pipeline',
        code: result.code,
        stdout: result.stdout,
        stderr: result.stderr
      });
    }
    // Try to pull the article id back out of stdout.
    let articleId = null;
    const m = /article:\s+([a-z0-9-]+)/i.exec(result.stdout);
    if (m) articleId = m[1];
    // Fallback: guess from payload.
    if (!articleId && payload.id) articleId = payload.id;

    const updated = db.updateQueuedStory({
      id, status: 'published',
      publishedArticleId: articleId,
      publishedAt: new Date().toISOString()
    });
    if (current.submissionId) {
      db.updateSubmission({
        id: current.submissionId, status: 'published',
        reviewedBy: req.adminUser.id, reviewedAt: new Date().toISOString(),
        resultingStoryId: articleId
      });
    }
    logAction(req.adminUser.id, 'story.publish', 'story', id, { articleId });
    res.json({ story: updated, publish: { stdout: result.stdout, stderr: result.stderr } });
  } catch (err) {
    res.status(500).json({ error: 'publish failed: ' + err.message });
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
});

// Schedule a queued story for a timed edition release (cadence engine).
// Body: { at?: ISO } — if omitted, uses the next eligible drop honoring the
// 1-hour review cutoff. A scheduled story is auto-published at its drop time.
router.post('/stories/queue/:id/schedule', (req, res) => {
  const id = Number(req.params.id);
  const current = db.findQueuedStory(id);
  if (!current) return res.status(404).json({ error: 'not found' });
  if (current.status === 'published') return res.status(400).json({ error: 'already published' });
  if (current.status === 'rejected') return res.status(400).json({ error: 'rejected story cannot be scheduled' });

  const b = req.body || {};
  let drop;
  if (b.at) {
    const at = new Date(b.at);
    if (isNaN(at.getTime())) return res.status(400).json({ error: 'invalid at timestamp' });
    const minTime = Date.now() + scheduler.CUTOFF_MIN * 60_000;
    if (at.getTime() < minTime) {
      return res.status(400).json({ error: `scheduled time must be at least ${scheduler.CUTOFF_MIN} minutes out (review cutoff).` });
    }
    drop = { at, edition: null };
  } else {
    const ne = scheduler.nextEligibleDrop();
    drop = { at: ne.at, edition: ne.edition };
  }

  const story = db.scheduleQueuedStory({ id, publishAt: drop.at.toISOString(), edition: drop.edition });
  if (current.submissionId) {
    db.updateSubmission({ id: current.submissionId, status: 'approved', reviewedBy: req.adminUser.id, reviewedAt: new Date().toISOString() });
  }
  logAction(req.adminUser.id, 'story.schedule', 'story', id, { publishAt: drop.at.toISOString(), edition: drop.edition });
  res.json({ story });
});

// Re-queue a rejected story as a fresh draft for a future edition.
// Clears the old drop stamp so it cannot auto-publish on re-queue —
// the director gives it a new drop via "Schedule next drop".
router.post('/stories/queue/:id/requeue', (req, res) => {
  const id = Number(req.params.id);
  const current = db.findQueuedStory(id);
  if (!current) return res.status(404).json({ error: 'not found' });
  if (current.status !== 'rejected') return res.status(400).json({ error: 'only rejected stories can be re-queued' });
  const story = db.updateQueuedStory({
    id, status: 'draft', clearDrop: true,
    editorNotes: '[admin] re-queued from the rejected store — needs a fresh drop stamp'
  });
  logAction(req.adminUser.id, 'story.requeue', 'story', id);
  res.json({ story });
});

// List all scheduled (not yet released) stories.
router.get('/stories/scheduled', (req, res) => {
  res.json({ stories: db.listScheduledStories({ limit: 100 }), schedule: scheduler.scheduleInfo() });
});


// -------------------- SOCIAL QUEUE --------------------
// v1: the social producer agents (YouTube Shorts / TikTok / Instagram Reels)
// file video packages here ~30 min after each edition drop. The director
// reviews, approves, and marks posted. Posting itself stays manual — no
// platform API integration in v1.

const SOCIAL_PLATFORMS = new Set(['youtube_shorts', 'tiktok', 'instagram_reels']);
const SOCIAL_STATUSES = new Set(['draft', 'approved', 'posted']);

router.get('/social/queue', (req, res) => {
  const platform = SOCIAL_PLATFORMS.has(req.query.platform) ? req.query.platform : null;
  const status = SOCIAL_STATUSES.has(req.query.status) ? req.query.status : null;
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  const offset = Math.max(0, Number(req.query.offset) || 0);
  res.json({ drafts: db.listSocialDrafts({ platform, status, limit, offset }) });
});

router.get('/social/queue/:id', (req, res) => {
  const draft = db.findSocialDraft(Number(req.params.id));
  if (!draft) return res.status(404).json({ error: 'not found' });
  res.json({ draft });
});

router.patch('/social/queue/:id', (req, res) => {
  const id = Number(req.params.id);
  const current = db.findSocialDraft(id);
  if (!current) return res.status(404).json({ error: 'not found' });
  const b = req.body || {};
  const platform = b.platform != null && SOCIAL_PLATFORMS.has(String(b.platform)) ? String(b.platform) : null;
  const status = b.status != null && SOCIAL_STATUSES.has(String(b.status)) ? String(b.status) : null;
  const hashtags = Array.isArray(b.hashtags) ? b.hashtags.map(String).slice(0, 12) : null;
  const str = (v, n) => typeof v === 'string' ? v.slice(0, n) : null;
  const draft = db.updateSocialDraft({
    id,
    platform,
    storyId: b.storyId != null ? str(b.storyId, 200) : null,
    storyTitle: b.storyTitle != null ? str(b.storyTitle, 300) : null,
    hook: b.hook != null ? str(b.hook, 500) : null,
    script: b.script != null ? str(b.script, 4000) : null,
    caption: b.caption != null ? str(b.caption, 2000) : null,
    hashtags,
    artPick: b.artPick != null ? str(b.artPick, 500) : null,
    cta: b.cta != null ? str(b.cta, 500) : null,
    status,
    editorNotes: typeof b.editorNotes === 'string' ? b.editorNotes.slice(0, 4000) : null,
    postedAt: status === 'posted' ? new Date().toISOString() : (b.postedAt != null ? str(b.postedAt, 40) : null)
  });
  logAction(req.adminUser.id, `social.${status || 'edit'}`, 'social_draft', id, { platform: draft.platform, status: draft.status });
  res.json({ draft });
});

router.delete('/social/queue/:id', (req, res) => {
  try {
    const id = Number(req.params.id);
    const current = db.findSocialDraft(id);
    if (!current) return res.status(404).json({ error: 'not found' });
    db.deleteSocialDraft(id);
    logAction(req.adminUser.id, 'social.delete', 'social_draft', id);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'delete failed: ' + err.message });
  }
});

// -------------------- USERS / ROLES --------------------

const USER_ROLES = ['parent', 'teacher', 'beta_tester', 'editor', 'admin'];

router.get('/users', requireFullAdmin, (req, res) => {
  const q = String(req.query.q || '').trim();
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
  const offset = Math.max(0, Number(req.query.offset) || 0);
  res.json({
    users: db.searchUsers({ q, limit, offset }),
    total: db.countUsersSearch(q),
    admins: db.countAdmins()
  });
});

router.get('/users/:id', requireFullAdmin, (req, res) => {
  const user = db.findUserForAdmin(Number(req.params.id));
  if (!user) return res.status(404).json({ error: 'not found' });
  res.json({ user });
});

router.patch('/users/:id/role', requireFullAdmin, (req, res) => {
  const id = Number(req.params.id);
  // Accept either { roles: [...] } (multi-role) or legacy { role: "..." }.
  let roles = req.body.roles;
  if (roles == null && req.body.role != null) roles = [req.body.role];
  if (!Array.isArray(roles)) return res.status(400).json({ error: 'roles must be an array' });
  roles = [...new Set(roles.map(r => String(r).trim()).filter(r => USER_ROLES.includes(r)))];
  if (!roles.length) return res.status(400).json({ error: 'roles must be a non-empty subset of ' + USER_ROLES.join('|') });
  const target = db.findUserById(id);
  if (!target) return res.status(404).json({ error: 'not found' });
  const targetRoles = userRoles(target);
  // Guard: never leave the site without an admin.
  if (targetRoles.includes('admin') && !roles.includes('admin') && db.countAdmins() <= 1) {
    return res.status(400).json({ error: 'Cannot demote the last remaining admin.' });
  }
  if (id === req.adminUser.id && !roles.includes('admin')) {
    return res.status(400).json({ error: 'You cannot remove your own admin access.' });
  }
  const user = db.setUserRoles(id, roles);
  logAction(req.adminUser.id, 'user.role.set', 'user', id, { roles });
  res.json({ user: db.findUserForAdmin(id) });
});

// Update editable profile fields + admin notes.
router.patch('/users/:id', requireFullAdmin, (req, res) => {
  const id = Number(req.params.id);
  const target = db.findUserById(id);
  if (!target) return res.status(404).json({ error: 'not found' });

  const body = req.body || {};
  if (body.displayName != null) {
    const name = String(body.displayName).trim();
    if (!isValidDisplayName(name)) return res.status(400).json({ error: 'display name must be 2-40 chars.' });
    db.updateUser({ id, displayName: name });
  }
  if (body.adminNotes != null) {
    const notes = String(body.adminNotes).slice(0, 2000);
    db.setAdminNotes(id, notes);
  }
  logAction(req.adminUser.id, 'user.update', 'user', id, {
    fields: Object.keys(body).filter(k => ['displayName', 'adminNotes'].includes(k))
  });
  res.json({ user: db.findUserForAdmin(id) });
});

// Admin-initiated password reset. If no password is supplied, we generate a
// strong temporary one and return it once so the admin can share it securely.
router.post('/users/:id/reset-password', requireFullAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const target = db.findUserById(id);
  if (!target) return res.status(404).json({ error: 'not found' });

  let password = String((req.body && req.body.password) || '');
  let generated = false;
  if (!password) {
    // 12-char temp password: unambiguous alphabet, mixed case + digits.
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
    const bytes = crypto.randomBytes(12);
    password = Array.from(bytes, b => alphabet[b % alphabet.length]).join('');
    generated = true;
  }
  if (!isValidPassword(password)) return res.status(400).json({ error: 'password must be 8-200 chars.' });

  const hash = await hashPassword(password);
  db.changePassword(id, hash);
  logAction(req.adminUser.id, 'user.password.reset', 'user', id, { generated });
  res.json({ ok: true, generated, tempPassword: generated ? password : undefined });
});

// Admin-initiated *self-service* reset: mint a reset token, email the member a
// link, and also return the link so the admin can copy/share it when email
// delivery isn't configured yet. Does not change the member's current password.
router.post('/users/:id/send-reset', requireFullAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const target = db.findUserById(id);
  if (!target) return res.status(404).json({ error: 'not found' });

  const token = crypto.randomBytes(24).toString('hex');
  const expiresAt = Date.now() + 60 * 60 * 1000; // 1 hour
  db.createPasswordReset({ userId: id, token, expiresAt });

  const origin = process.env.SITE_ORIGIN ||
    (process.env.NODE_ENV === 'production'
      ? 'https://skynet-nexus-production.up.railway.app'
      : 'http://localhost:' + (Number(process.env.PORT) || 4180));
  const link = origin + '/pages/password-reset.html?token=' + encodeURIComponent(token);

  let emailed = false;
  try {
    const { sendMail, passwordResetEmail } = require('./mailer');
    const mail = passwordResetEmail(link);
    const result = await sendMail({ to: target.email, subject: mail.subject, html: mail.html, text: mail.text });
    emailed = !!(result && result.ok);
  } catch (e) { /* fall through to returning the link */ }

  logAction(req.adminUser.id, 'user.password.send-reset', 'user', id, { emailed });
  res.json({ ok: true, emailed, link });
});

router.delete('/users/:id', requireFullAdmin, (req, res) => {
  const id = Number(req.params.id);
  const target = db.findUserById(id);
  if (!target) return res.status(404).json({ error: 'not found' });
  if (id === req.adminUser.id) return res.status(400).json({ error: 'You cannot delete your own account here.' });
  if (userRoles(target).includes('admin') && db.countAdmins() <= 1) {
    return res.status(400).json({ error: 'Cannot delete the last remaining admin.' });
  }
  const ok = db.deleteUser(id);
  if (!ok) return res.status(404).json({ error: 'not found' });
  logAction(req.adminUser.id, 'user.delete', 'user', id, { email: target.email });
  res.json({ ok: true });
});

// -------------------- AUDIT LOG --------------------

router.get('/actions', (req, res) => {
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
  const offset = Math.max(0, Number(req.query.offset) || 0);
  res.json({ actions: db.listAdminActions({ limit, offset }) });
});

// -------------------- MANIFEST-BACKED ARTICLE LIST --------------------

router.get('/articles', (req, res) => {
  const manifest = readManifest();
  const articles = (manifest.articles || []).slice().sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  res.json({ articles });
});

// -------------------- SEED / RESET UTILITY: create admin account --------------------
// -------------------- ANALYTICS --------------------

router.get('/analytics/aggregate', (req, res) => {
  const days = Number(req.query.days) || 7;
  const data = analytics.getAggregateAnalytics({ days });
  res.json(data);
});

router.get('/analytics/agent/:slug', (req, res) => {
  const slug = String(req.params.slug || '');
  const days = Number(req.query.days) || 7;
  if (!slug) return res.status(400).json({ error: 'slug required' });
  const data = analytics.getAgentAnalytics(slug, { days });
  if (!data) return res.status(404).json({ error: 'agent not found' });
  res.json(data);
});

router.get('/analytics/channel/:channel', (req, res) => {
  const channel = String(req.params.channel || '');
  const days = Number(req.query.days) || 7;
  if (!channel) return res.status(400).json({ error: 'channel required' });
  const data = analytics.getChannelAnalytics(channel, { days });
  if (!data) return res.status(404).json({ error: 'channel not found' });
  res.json(data);
});

router.get('/analytics/story/:id', (req, res) => {
  const id = String(req.params.id || '');
  if (!id) return res.status(400).json({ error: 'id required' });
  const data = analytics.getStoryAnalytics(id);
  if (!data) return res.status(404).json({ error: 'story not found' });
  res.json(data);
});

router.get('/analytics/export/stories', (req, res) => {
  const format = req.query.format || 'json';
  const channel = req.query.channel || null;
  const filter = channel ? { channel } : {};
  
  if (format === 'csv') {
    const csv = analytics.exportStoriesAsCSV(filter);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename=stories.csv');
    res.send(csv);
  } else {
    const json = analytics.exportStoriesAsJSON(filter);
    res.json({ stories: json });
  }
});

// POST /api/admin/bootstrap-admin - only usable if there are ZERO admins yet, or by an existing admin.
// Accepts { email, password, displayName } and creates or promotes.
// (bootstrap-admin moved above router.use — see below)

// GET /admin/images/list — returns list of images inside channel subfolders (merged recursively from ComfyUI outputs, users folder, and repo)
router.get('/images/list', (req, res) => {
  try {
    const { COMFY_PATH } = require('./sync-comfy-helper');
    const { USERS_DIR } = require('./storage');
    const repoChannelsDir = path.join(ROOT, 'public', 'assets', 'img', 'channels');
    
    const validCats = ['skynet', 'ai', 'space', 'robotics', 'biotech', 'quantum', 'climate', 'engineering', 'math', 'cyber', 'gaming', 'music', 'stem', 'play', 'network'];
    const result = {};

    function readFilesRecursive(baseDir, currentSubdir = '') {
      const dirPath = path.join(baseDir, currentSubdir);
      if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) return [];
      
      let results = [];
      const items = fs.readdirSync(dirPath);
      items.forEach(item => {
        const rel = currentSubdir ? `${currentSubdir}/${item}` : item;
        const full = path.join(baseDir, rel);
        const stats = fs.statSync(full);
        if (stats.isDirectory()) {
          results = results.concat(readFilesRecursive(baseDir, rel));
        } else if (stats.isFile() && /\.(jpe?g|png|webp|gif|svg)$/i.test(item)) {
          results.push(rel);
        }
      });
      return results;
    }
    
    validCats.forEach(ch => {
      const filenames = new Set();
      
      // 1. Default repo channels folder
      const repoPath = path.join(repoChannelsDir, ch);
      readFilesRecursive(repoPath).forEach(f => filenames.add(f));
      
      // 2. ComfyUI outputs folder
      if (fs.existsSync(COMFY_PATH)) {
        const comfyDirs = fs.readdirSync(COMFY_PATH);
        const matchedDir = comfyDirs.find(d => d.toLowerCase() === ch.toLowerCase());
        if (matchedDir) {
          const comfyPath = path.join(COMFY_PATH, matchedDir);
          readFilesRecursive(comfyPath).forEach(f => filenames.add(f));
        }
      }
      
      // 3. Users uploads folder
      const userPath = path.join(USERS_DIR, ch);
      readFilesRecursive(userPath).forEach(f => filenames.add(f));
      
      result[ch] = Array.from(filenames);
    });
    
    res.json({ ok: true, images: result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /admin/images/upload — upload new base64 image with custom/auto-naming up to 100
router.post('/images/upload', (req, res) => {
  try {
    const { channel, filename, base64, customName, overwrite } = req.body;
    if (!channel || !filename || !base64) {
      return res.status(400).json({ error: 'Missing channel, filename, or base64.' });
    }
    
    const validCats = ['skynet', 'ai', 'space', 'robotics', 'biotech', 'quantum', 'climate', 'engineering', 'math', 'cyber', 'gaming', 'music', 'stem', 'play', 'network'];
    if (!validCats.includes(channel)) {
      return res.status(400).json({ error: 'Invalid channel name.' });
    }
    
    const { USERS_DIR } = require('./storage');
    const dir = path.join(USERS_DIR, channel);
    fs.mkdirSync(dir, { recursive: true });
    
    let ext = '.jpg';
    const extMatch = filename.match(/\.(jpe?g|png|webp|gif|svg)$/i);
    if (extMatch) ext = extMatch[0].toLowerCase();
    
    let targetName = '';
    
    if (customName && customName.trim()) {
      let cleanCustom = customName.trim().replace(/[^a-zA-Z0-9_\.-]/g, '_');
      if (!/\.(jpe?g|png|webp|gif|svg)$/i.test(cleanCustom)) {
        cleanCustom += ext;
      }
      targetName = cleanCustom;
    } else {
      const files = fs.readdirSync(dir);
      const numbers = new Set();
      files.forEach(f => {
        const m = f.match(/^(\d+)\.(jpe?g|png|webp|gif|svg)$/i);
        if (m) {
          const num = parseInt(m[1], 10);
          if (num >= 1 && num <= 100) {
            numbers.add(num);
          }
        }
      });
      
      let nextNum = 1;
      while (nextNum <= 100 && numbers.has(nextNum)) {
        nextNum++;
      }
      
      if (nextNum > 100) {
        return res.status(400).json({ error: 'Pool is full! Capped at 100 images per channel.' });
      }
      
      targetName = nextNum + ext;
    }
    
    const filePath = path.join(dir, targetName);
    
    if (fs.existsSync(filePath) && !overwrite) {
      return res.json({ conflict: true, filename: targetName });
    }
    
    const dataStr = base64.replace(/^data:image\/\w+;base64,/, '');
    const buffer = Buffer.from(dataStr, 'base64');
    
    fs.writeFileSync(filePath, buffer);
    console.log(`[admin-routes] Saved uploaded image to: ${filePath}`);
    res.json({ ok: true, path: `/assets/img/channels/${channel}/${targetName}`, filename: targetName });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /admin/images/delete-batch — delete multiple images from a channel pool
router.post('/images/delete-batch', (req, res) => {
  try {
    const { channel, filenames } = req.body;
    if (!channel || !Array.isArray(filenames) || !filenames.length) {
      return res.status(400).json({ error: 'Missing channel or filenames array.' });
    }
    
    const validCats = ['skynet', 'ai', 'space', 'robotics', 'biotech', 'quantum', 'climate', 'engineering', 'math', 'cyber', 'gaming', 'music', 'stem', 'play', 'network'];
    if (!validCats.includes(channel)) {
      return res.status(400).json({ error: 'Invalid channel name.' });
    }
    
    const { COMFY_PATH } = require('./sync-comfy-helper');
    const { USERS_DIR } = require('./storage');
    const repoChannelsDir = path.join(ROOT, 'public', 'assets', 'img', 'channels');
    let deletedCount = 0;
    
    filenames.forEach(filename => {
      const cleanName = filename.replace(/[^a-zA-Z0-9_\.-]/g, '_');
      let didDelete = false;
      
      const repoPath = path.join(repoChannelsDir, channel, cleanName);
      if (fs.existsSync(repoPath)) {
        fs.unlinkSync(repoPath);
        didDelete = true;
      }
      
      const userPath = path.join(USERS_DIR, channel, cleanName);
      if (fs.existsSync(userPath)) {
        fs.unlinkSync(userPath);
        didDelete = true;
      }
      
      if (fs.existsSync(COMFY_PATH)) {
        const comfyDirs = fs.readdirSync(COMFY_PATH);
        const matchedDir = comfyDirs.find(d => d.toLowerCase() === channel.toLowerCase());
        if (matchedDir) {
          const comfyPath = path.join(COMFY_PATH, matchedDir, cleanName);
          if (fs.existsSync(comfyPath)) {
            fs.unlinkSync(comfyPath);
            didDelete = true;
          }
        }
      }
      
      if (didDelete) {
        deletedCount++;
      }
    });
    
    logAction(req.adminUser.id, 'images.delete_batch', 'system', null, { channel, count: deletedCount });
    res.json({ ok: true, deletedCount });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /admin/images/rename — rename a file in a channel's pool
router.post('/images/rename', (req, res) => {
  try {
    const { channel, oldFilename, newFilename } = req.body;
    if (!channel || !oldFilename || !newFilename) {
      return res.status(400).json({ error: 'Missing channel, oldFilename, or newFilename.' });
    }

    const validCats = ['skynet', 'ai', 'space', 'robotics', 'biotech', 'quantum', 'climate', 'engineering', 'math', 'cyber', 'gaming', 'music', 'stem', 'play', 'network'];
    if (!validCats.includes(channel)) {
      return res.status(400).json({ error: 'Invalid channel.' });
    }

    const { COMFY_PATH } = require('./sync-comfy-helper');
    const { USERS_DIR } = require('./storage');
    const repoChannelsDir = path.join(ROOT, 'public', 'assets', 'img', 'channels');

    const cleanOld = oldFilename.replace(/[^a-zA-Z0-9_\.-]/g, '_');
    let cleanNew = newFilename.trim().replace(/[^a-zA-Z0-9_\.-]/g, '_');

    const extMatch = oldFilename.match(/\.(jpe?g|png|webp|gif|svg)$/i);
    if (extMatch && !/\.(jpe?g|png|webp|gif|svg)$/i.test(cleanNew)) {
      cleanNew += extMatch[0].toLowerCase();
    }

    let renamed = false;

    const repoOld = path.join(repoChannelsDir, channel, cleanOld);
    const repoNew = path.join(repoChannelsDir, channel, cleanNew);
    if (fs.existsSync(repoOld)) {
      fs.renameSync(repoOld, repoNew);
      renamed = true;
    }

    const userOld = path.join(USERS_DIR, channel, cleanOld);
    const userNew = path.join(USERS_DIR, channel, cleanNew);
    if (fs.existsSync(userOld)) {
      fs.renameSync(userOld, userNew);
      renamed = true;
    }

    if (fs.existsSync(COMFY_PATH)) {
      const comfyDirs = fs.readdirSync(COMFY_PATH);
      const matchedDir = comfyDirs.find(d => d.toLowerCase() === channel.toLowerCase());
      if (matchedDir) {
        const comfyOld = path.join(COMFY_PATH, matchedDir, cleanOld);
        const comfyNew = path.join(COMFY_PATH, matchedDir, cleanNew);
        if (fs.existsSync(comfyOld)) {
          fs.renameSync(comfyOld, comfyNew);
          renamed = true;
        }
      }
    }

    if (!renamed) {
      return res.status(404).json({ error: 'Source file does not exist.' });
    }

    logAction(req.adminUser.id, 'images.rename', 'system', null, { channel, oldFilename, newFilename: cleanNew });
    res.json({ ok: true, filename: cleanNew });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /admin/images/move — move a file from one channel pool to another
router.post('/images/move', (req, res) => {
  try {
    const { sourceChannel, targetChannel, filename } = req.body;
    if (!sourceChannel || !targetChannel || !filename) {
      return res.status(400).json({ error: 'Missing sourceChannel, targetChannel, or filename.' });
    }

    const validCats = ['skynet', 'ai', 'space', 'robotics', 'biotech', 'quantum', 'climate', 'engineering', 'math', 'cyber', 'gaming', 'music', 'stem', 'play', 'network'];
    if (!validCats.includes(sourceChannel) || !validCats.includes(targetChannel)) {
      return res.status(400).json({ error: 'Invalid channels.' });
    }

    const { COMFY_PATH } = require('./sync-comfy-helper');
    const { USERS_DIR } = require('./storage');
    const repoChannelsDir = path.join(ROOT, 'public', 'assets', 'img', 'channels');

    const cleanName = filename.replace(/[^a-zA-Z0-9_\.-]/g, '_');
    let moved = false;

    const repoSrc = path.join(repoChannelsDir, sourceChannel, cleanName);
    const repoDst = path.join(repoChannelsDir, targetChannel, cleanName);
    if (fs.existsSync(repoSrc)) {
      fs.mkdirSync(path.dirname(repoDst), { recursive: true });
      fs.renameSync(repoSrc, repoDst);
      moved = true;
    }

    const userSrc = path.join(USERS_DIR, sourceChannel, cleanName);
    const userDst = path.join(USERS_DIR, targetChannel, cleanName);
    if (fs.existsSync(userSrc)) {
      fs.mkdirSync(path.dirname(userDst), { recursive: true });
      fs.renameSync(userSrc, userDst);
      moved = true;
    }

    if (fs.existsSync(COMFY_PATH)) {
      const comfyDirs = fs.readdirSync(COMFY_PATH);
      const matchedSrcDir = comfyDirs.find(d => d.toLowerCase() === sourceChannel.toLowerCase());
      const matchedDstDir = comfyDirs.find(d => d.toLowerCase() === targetChannel.toLowerCase()) || targetChannel;
      if (matchedSrcDir) {
        const comfySrc = path.join(COMFY_PATH, matchedSrcDir, cleanName);
        const comfyDst = path.join(COMFY_PATH, matchedDstDir, cleanName);
        if (fs.existsSync(comfySrc)) {
          fs.mkdirSync(path.dirname(comfyDst), { recursive: true });
          fs.renameSync(comfySrc, comfyDst);
          moved = true;
        }
      }
    }

    if (!moved) {
      return res.status(404).json({ error: 'Source file does not exist.' });
    }

    logAction(req.adminUser.id, 'images.move', 'system', null, { filename: cleanName, source: sourceChannel, target: targetChannel });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH /admin/stories/published/:id — edit published post payload & sync to disk JSON + manifest
router.patch('/stories/published/:id', (req, res) => {
  try {
    const id = Number(req.params.id);
    const current = db.findQueuedStory(id);
    if (!current) return res.status(404).json({ error: 'not found' });
    if (current.status !== 'published') return res.status(400).json({ error: 'story is not published yet' });
    
    const b = req.body || {};
    const payload = b.payload && typeof b.payload === 'object' ? b.payload : null;
    if (!payload) return res.status(400).json({ error: 'Missing updated payload.' });
    
    // 1. Update SQLite DB
    const story = db.updateQueuedStory({ id, payload });
    
    // 2. Resolve article JSON file path on disk
    const pubId = current.publishedArticleId;
    if (pubId) {
      const artPath = path.join(DATA_DIR, 'articles', pubId + '.json');
      if (fs.existsSync(artPath)) {
        let existing = {};
        try { existing = JSON.parse(fs.readFileSync(artPath, 'utf8')); } catch(e) {}
        
        const merged = Object.assign({}, existing, payload, {
          id: existing.id || payload.id,
          slug: existing.slug || payload.slug
        });
        
        fs.writeFileSync(artPath, JSON.stringify(merged, null, 2), 'utf8');
        console.log(`[admin-routes] Updated JSON file on disk: ${artPath}`);
      }
      
      // 3. Update data/manifest.json
      const manifestPath = path.join(DATA_DIR, 'manifest.json');
      if (fs.existsSync(manifestPath)) {
        let manifest = {};
        try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch(e) {}
        
        if (manifest && Array.isArray(manifest.articles)) {
          const index = manifest.articles.findIndex(a => a.id === payload.id || a.slug === payload.slug);
          if (index !== -1) {
            const existingInManifest = manifest.articles[index];
            manifest.articles[index] = Object.assign({}, existingInManifest, payload, {
              id: existingInManifest.id || payload.id,
              slug: existingInManifest.slug || payload.slug
            });
            fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
            console.log(`[admin-routes] Updated entry in manifest.json for: ${payload.id}`);
          }
        }
      }
    }
    
    logAction(req.adminUser.id, 'story.publish.edit', 'story', id, { title: payload.title });
    res.json({ ok: true, story });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH /admin/articles/:slug — update a published article by slug.
// Works for auto-published stories, which are cleared from the review queue on
// publish (so PATCH /stories/published/:id cannot reach them). Merges the given
// fields into the article JSON file on disk and the manifest entry.
// Body: { heroImage?: string, title?: string, ... } — id/slug/path are protected.
router.patch('/articles/:slug', (req, res) => {
  try {
    const slug = String(req.params.slug || '');
    const b = req.body || {};
    if (!slug) return res.status(400).json({ error: 'slug required' });
    if (!b || typeof b !== 'object' || Array.isArray(b)) return res.status(400).json({ error: 'Missing update body.' });

    const manifestPath = path.join(DATA_DIR, 'manifest.json');
    let manifest = {};
    try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); }
    catch (e) { return res.status(500).json({ error: 'cannot read manifest' }); }
    const articles = Array.isArray(manifest.articles) ? manifest.articles : [];
    const index = articles.findIndex(a => a && (a.slug === slug || a.id === slug));
    if (index === -1) return res.status(404).json({ error: 'article not found' });
    const entry = articles[index];
    if (!entry.path || typeof entry.path !== 'string') return res.status(500).json({ error: 'article has no file path' });

    // Resolve the article JSON file; keep it inside DATA_DIR/articles.
    // Manifest paths look like "data/articles/2026-10-05/<slug>.json" — the
    // leading data/ is relative to the volume root, so strip it for DATA_DIR.
    const articlesDir = path.resolve(path.join(DATA_DIR, 'articles'));
    const relPath = entry.path.replace(/^(\.\/)?data\//, '');
    const artPath = path.resolve(path.join(DATA_DIR, relPath));
    if (artPath !== articlesDir && !artPath.startsWith(articlesDir + path.sep)) {
      return res.status(400).json({ error: 'invalid article path' });
    }
    let fileData = {};
    try { fileData = JSON.parse(fs.readFileSync(artPath, 'utf8')); } catch (e) {}

    // Protect identity fields from being overwritten.
    const update = Object.assign({}, b);
    delete update.id; delete update.slug; delete update.path;

    const merged = Object.assign({}, fileData, update);
    fs.writeFileSync(artPath, JSON.stringify(merged, null, 2), 'utf8');

    articles[index] = Object.assign({}, entry, update);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    logAction(req.adminUser.id, 'article.edit', 'article', entry.id, { fields: Object.keys(update) }, clientIp(req));
    res.json({ ok: true, id: entry.id, slug: entry.slug });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /admin/articles/:slug — delete a published article by slug.
// Works for auto-published stories, which are cleared from the review queue on
// publish (the scheduler sweeps published rows out of queued_stories after
// each drop, so DELETE /stories/published/:id 404s for them and Reject only
// flips a queue status). Removes the article JSON file from disk and the
// manifest entry.
router.delete('/articles/:slug', (req, res) => {
  try {
    const slug = String(req.params.slug || '');
    if (!slug) return res.status(400).json({ error: 'slug required' });

    const manifestPath = path.join(DATA_DIR, 'manifest.json');
    let manifest = {};
    try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); }
    catch (e) { return res.status(500).json({ error: 'cannot read manifest' }); }
    const articles = Array.isArray(manifest.articles) ? manifest.articles : [];
    const index = articles.findIndex(a => a && (a.slug === slug || a.id === slug || (typeof a.id === 'string' && a.id.endsWith('-' + slug))));
    if (index === -1) return res.status(404).json({ error: 'article not found' });
    const entry = articles[index];
    if (!entry.path || typeof entry.path !== 'string') return res.status(500).json({ error: 'article has no file path' });

    // Resolve the article JSON file; keep it inside DATA_DIR/articles.
    // Manifest paths look like "data/articles/2026-10-05/<slug>.json" — the
    // leading data/ is relative to the volume root, so strip it for DATA_DIR.
    const articlesDir = path.resolve(path.join(DATA_DIR, 'articles'));
    const relPath = entry.path.replace(/^(\.\/)?data\//, '');
    const artPath = path.resolve(path.join(DATA_DIR, relPath));
    if (artPath !== articlesDir && !artPath.startsWith(articlesDir + path.sep)) {
      return res.status(400).json({ error: 'invalid article path' });
    }
    if (fs.existsSync(artPath)) {
      fs.unlinkSync(artPath);
      console.log(`[admin-routes] Deleted JSON file from disk: ${artPath}`);
    }

    articles.splice(index, 1);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    console.log(`[admin-routes] Removed entry from manifest.json for: ${entry.id}`);

    logAction(req.adminUser.id, 'article.delete', 'article', entry.id, { slug: entry.slug }, clientIp(req));
    res.json({ ok: true, id: entry.id, slug: entry.slug });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /admin/stories/published/:id — delete published post from DB, disk JSON, and manifest
router.delete('/stories/published/:id', (req, res) => {
  try {
    const id = Number(req.params.id);
    const current = db.findQueuedStory(id);
    if (!current) return res.status(404).json({ error: 'not found' });
    if (current.status !== 'published') return res.status(400).json({ error: 'story is not published' });
    
    let payload = {};
    try { payload = JSON.parse(current.payload); } catch(e) {}
    
    // 1. Delete from database
    db.deleteQueuedStory(id);
    
    // 2. Delete JSON file from disk
    const pubId = current.publishedArticleId;
    if (pubId) {
      const artPath = path.join(DATA_DIR, 'articles', pubId + '.json');
      if (fs.existsSync(artPath)) {
        fs.unlinkSync(artPath);
        console.log(`[admin-routes] Deleted JSON file from disk: ${artPath}`);
      }
      
      // 3. Remove from manifest.json
      const manifestPath = path.join(DATA_DIR, 'manifest.json');
      if (fs.existsSync(manifestPath)) {
        let manifest = {};
        try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch(e) {}
        
        if (manifest && Array.isArray(manifest.articles)) {
          manifest.articles = manifest.articles.filter(a => a.id !== payload.id && a.slug !== payload.slug);
          fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
          console.log(`[admin-routes] Removed entry from manifest.json for: ${payload.id}`);
        }
      }
    }
    
    logAction(req.adminUser.id, 'story.publish.delete', 'story', id, { title: payload.title });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/system/run-maintenance', (req, res) => {
  try {
    const { DatabaseSync } = require('node:sqlite');
    const { DB_PATH } = require('./storage');
    const rawDb = new DatabaseSync(DB_PATH);
    
    // 1. Delete expired sessions
    const nowMs = Date.now();
    const delSessions = rawDb.prepare("DELETE FROM sessions WHERE expires_at < ?").run(nowMs);
    
    // 2. Run SQLite PRAGMA optimize
    rawDb.exec("PRAGMA optimize;");
    
    // 3. Run SQLite VACUUM to shrink size
    rawDb.exec("VACUUM;");
    
    logAction(req.adminUser.id, 'system.run-maintenance', 'system', null, { deletedSessions: delSessions.changes });
    res.json({ ok: true, deletedSessionsCount: delSessions.changes });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// -------------------- CORRESPONDENTS DASHBOARD --------------------
// Kid-facing correspondent profiles (bio, fun fact, portrait styles).
// Guarded by router.use(requireAdminRole) at the top like everything else here.
const CORRESPONDENT_STYLES = ['human', 'animal', 'skynet'];
const CORRESPONDENT_STATUSES = ['active', 'paused', 'offline'];

router.get('/correspondents', (req, res) => {
  // Same 13-person roster as the public directory: channel correspondents only.
  const correspondents = db.listStaff()
    .filter(s => s.kind === 'agent' && s.slug.indexOf('agent-') === 0 && s.channel);
  res.json({ correspondents });
});

router.patch('/correspondents/:slug', (req, res) => {
  const slug = String(req.params.slug || '').trim().toLowerCase();
  const current = db.findStaffBySlug(slug);
  if (!current || current.kind !== 'agent') return res.status(404).json({ error: 'not found' });
  const b = req.body || {};
  const displayName = b.displayName != null ? String(b.displayName).trim() : null;
  const kidBio = b.kidBio != null ? String(b.kidBio) : null;
  const funFact = b.funFact != null ? String(b.funFact) : null;
  const status = b.status != null ? String(b.status).trim().toLowerCase() : null;
  if (displayName != null && (displayName.length < 1 || displayName.length > 60)) return res.status(400).json({ error: 'displayName 1–60 chars.' });
  if (kidBio != null && kidBio.length > 600) return res.status(400).json({ error: 'kidBio max 600 chars.' });
  if (funFact != null && funFact.length > 300) return res.status(400).json({ error: 'funFact max 300 chars.' });
  if (status != null && !CORRESPONDENT_STATUSES.includes(status)) return res.status(400).json({ error: 'status must be active, paused, or offline.' });
  const correspondent = db.updateStaff({ id: current.id, displayName, kidBio, funFact, status });
  logAction(req.adminUser.id, 'correspondent.update', 'staff', current.id, { slug });
  res.json({ correspondent });
});

router.post('/correspondents/:slug/portrait', (req, res) => {
  try {
    const slug = String(req.params.slug || '').trim().toLowerCase();
    const current = db.findStaffBySlug(slug);
    if (!current || current.kind !== 'agent') return res.status(404).json({ error: 'not found' });
    const b = req.body || {};
    const style = String(b.style || '').trim().toLowerCase();
    if (!CORRESPONDENT_STYLES.includes(style)) return res.status(400).json({ error: 'style must be human, animal, or skynet.' });
    const channel = current.channel;
    if (!channel || !CHANNELS.has(channel)) return res.status(400).json({ error: 'correspondent has no valid channel.' });
    const base64 = String(b.base64 || '').replace(/^data:image\/\w+;base64,/, '');
    if (!base64) return res.status(400).json({ error: 'base64 required' });
    if (base64.length > 4 * 1024 * 1024) return res.status(413).json({ error: 'image too large' });
    const { USERS_DIR } = require('./storage');
    const dir = path.join(USERS_DIR, channel);
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, `portrait-${style}.png`);
    if (path.dirname(filePath) !== dir) return res.status(400).json({ error: 'bad filename' });
    fs.writeFileSync(filePath, Buffer.from(base64, 'base64'));
    const publicPath = `/assets/img/channels/${channel}/portrait-${style}.png`;
    const patch = { id: current.id };
    if (style === 'human') patch.portraitHuman = publicPath;
    else if (style === 'animal') patch.portraitAnimal = publicPath;
    else patch.portraitSkynet = publicPath;
    db.updateStaff(patch);
    logAction(req.adminUser.id, 'correspondent.portrait', 'staff', current.id, { slug, style });
    res.json({ ok: true, path: publicPath });
  } catch (e) {
    res.status(500).json({ error: 'portrait upload failed: ' + e.message });
  }
});

// -------------- NEXUS SHIELD security monitor --------------
security.registerSecurityRoutes(router, { requireFullAdmin, logAction });

// -------------- NEXUS SHIELD threat intelligence --------------
threatIntel.registerThreatIntelRoutes(router, { requireFullAdmin, logAction });


// -------------- AR SATELLITE LAB: 3D model moderation --------------
// Kid-uploaded .glb models land PENDING (invisible to everyone except admins
// via the authed endpoints below). Approve -> live for all users; the file
// moves to MODELS_DIR/live, served at /assets/models/live/<id>.glb.
const { MODELS_DIR } = require('./storage');
const MODEL_ID_RE = /^[0-9a-f]{16}$/i;
function readModelsAr() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'models.json'), 'utf8'));
    return Array.isArray(j.models) ? j.models : [];
  } catch (e) { return []; }
}
function writeModelsAr(models) {
  fs.writeFileSync(path.join(DATA_DIR, 'models.json'), JSON.stringify({ models }, null, 2));
}

// List pending models (metadata only — never file bytes).
router.get('/models/pending', (req, res) => {
  res.json({ models: readModelsAr().filter(m => m.status === 'pending') });
});

// Stream one pending .glb for the admin 3D preview (session-authed).
router.get('/models/pending/:id/file', (req, res) => {
  const id = String(req.params.id || '');
  if (!MODEL_ID_RE.test(id)) return res.status(400).json({ error: 'bad id' });
  const pendingDir = path.join(MODELS_DIR, 'pending');
  const fp = path.join(pendingDir, id + '.glb');
  if (path.dirname(fp) !== pendingDir) return res.status(400).json({ error: 'bad id' });
  if (!fs.existsSync(fp)) return res.status(404).json({ error: 'model file missing' });
  res.set('Content-Type', 'model/gltf-binary');
  res.sendFile(fp);
});

// Approve: move file to live, publish the fileUrl.
router.post('/models/:id/approve', (req, res) => {
  const id = String(req.params.id || '');
  if (!MODEL_ID_RE.test(id)) return res.status(400).json({ error: 'bad id' });
  const models = readModelsAr();
  const m = models.find(x => x.id === id);
  if (!m || m.status !== 'pending') return res.status(404).json({ error: 'pending model not found' });
  const pendingDir = path.join(MODELS_DIR, 'pending');
  const liveDir = path.join(MODELS_DIR, 'live');
  fs.mkdirSync(liveDir, { recursive: true });
  const srcP = path.join(pendingDir, id + '.glb');
  const dstP = path.join(liveDir, id + '.glb');
  if (path.dirname(srcP) !== pendingDir || path.dirname(dstP) !== liveDir) return res.status(400).json({ error: 'bad id' });
  if (!fs.existsSync(srcP)) return res.status(404).json({ error: 'model file missing' });
  fs.renameSync(srcP, dstP);
  m.status = 'live';
  m.fileUrl = `/assets/models/live/${id}.glb`;
  writeModelsAr(models);
  logAction(req.adminUser.id, 'model.approve', 'model', id, { name: m.name });
  console.log(`[models] approved: ${id} -> ${m.fileUrl}`);
  res.json({ ok: true, id, fileUrl: m.fileUrl });
});

// Reject: delete the pending file, keep the metadata record.
router.post('/models/:id/reject', (req, res) => {
  const id = String(req.params.id || '');
  if (!MODEL_ID_RE.test(id)) return res.status(400).json({ error: 'bad id' });
  const models = readModelsAr();
  const m = models.find(x => x.id === id);
  if (!m || m.status !== 'pending') return res.status(404).json({ error: 'pending model not found' });
  const pendingDir = path.join(MODELS_DIR, 'pending');
  const fp = path.join(pendingDir, id + '.glb');
  if (path.dirname(fp) !== pendingDir) return res.status(400).json({ error: 'bad id' });
  try { if (fs.existsSync(fp)) fs.unlinkSync(fp); } catch (e) {}
  m.status = 'rejected';
  m.fileUrl = null;
  writeModelsAr(models);
  logAction(req.adminUser.id, 'model.reject', 'model', id, { name: m.name });
  console.log(`[models] rejected: ${id}`);
  res.json({ ok: true, id });
});

module.exports = router;

