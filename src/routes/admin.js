import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { ulid } from 'ulid';
import { requireAdmin, requireCsrfHeader } from '../auth.js';
import { openDatabase, recordSmsLog } from '../db.js';
import { config } from '../config.js';
import { isUlid, maskPhone } from '../log-utils.js';
import { sendSms, sensConfigured, smsByteLength } from '../sens.js';
import { sendAlimtalk, alimtalkConfigured, getAlimtalkTemplates } from '../alimtalk.js';
import { enqueuePlate, enqueueSlices, removeSlices, slicerConfigured, slicesDir } from '../slicer.js';
import { lookupMessage, SENS_RETENTION_MS } from '../sens-history.js';
import { formatPhone, validPhone } from '../../public/js/phone.js';
import { printerConfigured, printerStatus, sendToPrinter } from '../printer.js';

// Artifacts the slicer worker writes per file (see slicer/pipeline.py).
const SLICE_ARTIFACT = /^(0\.(20|08)\.gcode\.3mf|candidates\/obj-\d{1,3}-[A-Z]\.gcode\.3mf|preview\/obj-\d{1,3}\.stl)$/;
const PRINT_DECISIONS = new Set(['approved', 'hold']);

function parseSlice(json) {
  if (!json) return null;
  try { return JSON.parse(json); } catch { return null; }
}

// Slice state of a quote_files row (camelCase aliases as selected below).
function sliceView(f) {
  return f.sliceStatus ? {
    status: f.sliceStatus,
    requestedAt: f.sliceRequestedAt,
    slicedAt: f.slicedAt,
    error: f.sliceError,
    // slice_layout also holds {choose} for a candidate re-slice, which isn't manual
    manualLayout: !!f.sliceLayout && !parseSlice(f.sliceLayout)?.choose && !parseSlice(f.sliceLayout)?.reuse,
    settings: parseSlice(f.sliceSettings) || null,
    result: parseSlice(f.sliceJson),
  } : null;
}

// Shared-plate state of a quote (camelCase aliases as selected above).
function plateView(q) {
  return q.plateStatus ? {
    status: q.plateStatus,
    requestedAt: q.plateRequestedAt,
    slicedAt: q.platedAt,
    error: q.plateError,
    manualLayout: !!q.plateLayout,
    result: parseSlice(q.plateJson),
    printSent: q.platePrintSentAt ? { at: q.platePrintSentAt, ...parseSlice(q.platePrintSentJson) } : null,
    settings: parseSlice(q.plateSettings) || null,
  } : null;
}

// The plate is built from the quote's files; changing them makes it stale.
async function dropPlate(db, quoteId) {
  db.prepare(`
    UPDATE quotes SET plate_status = NULL, plate_json = NULL, plate_error = NULL, plate_layout = NULL
    WHERE id = ? AND (plate_status IS NULL OR plate_status NOT IN ('pending', 'running'))
  `).run(quoteId);
  await removeSlices(quoteId, 'plate');
}

const FIELD_TYPES = new Set(['text', 'textarea', 'checkbox', 'notice']);

const BACKFILL_THUMB_MAX = 512 * 1024;
const BACKFILL_THUMB_DIM = 512;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);

function backfillValidatePng(buf) {
  if (buf.length < 24) return false;
  if (!PNG_MAGIC.equals(buf.subarray(0, 8))) return false;
  if (buf.subarray(12, 16).toString('ascii') !== 'IHDR') return false;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  return width > 0 && height > 0 && width <= BACKFILL_THUMB_DIM && height <= BACKFILL_THUMB_DIM;
}

async function readPngWidth(filePath) {
  let fh;
  try {
    fh = await fs.open(filePath, 'r');
    const buf = Buffer.alloc(24);
    const { bytesRead } = await fh.read(buf, 0, 24, 0);
    if (bytesRead < 24) return null;
    if (!PNG_MAGIC.equals(buf.subarray(0, 8))) return null;
    if (buf.subarray(12, 16).toString('ascii') !== 'IHDR') return null;
    return buf.readUInt32BE(16);
  } catch { return null; }
  finally { if (fh) await fh.close().catch(() => {}); }
}

export default async function adminRoutes(app) {
  app.get('/api/admin/quotes', { preHandler: requireAdmin }, async () => {
    const db = openDatabase();
    const rows = db.prepare(`
      SELECT q.id, q.phone, q.name, q.status, q.answers_json AS answersJson,
             q.created_at AS createdAt, q.deleted_at AS deletedAt,
             q.filament_g AS filamentG, q.filament_m AS filamentM,
             q.cost, q.discount, q.final_cost AS finalCost, q.actual_revenue AS actualRevenue, q.comment,
             q.plate_status AS plateStatus, q.plate_requested_at AS plateRequestedAt, q.plated_at AS platedAt,
             q.plate_json AS plateJson, q.plate_error AS plateError, q.plate_layout AS plateLayout,
             q.plate_print_sent_at AS platePrintSentAt, q.plate_print_sent_json AS platePrintSentJson,
             q.plate_settings AS plateSettings,
             (SELECT COUNT(*) FROM sms_log l WHERE l.quote_id = q.id) AS messageCount,
             NOT EXISTS (SELECT 1 FROM quotes q2 WHERE q2.user_id = q.user_id AND q2.created_at < q.created_at) AS isFirst,
             COALESCE(u.withdrawn_email, u.email) AS userEmail,
             u.name AS userName,
             u.withdrawn_at AS userWithdrawnAt
      FROM quotes q JOIN users u ON q.user_id = u.id
      ORDER BY q.created_at DESC
      LIMIT 500
    `).all();
    const files = db.prepare(`
      SELECT id, quote_id AS quoteId, filename, size_bytes AS sizeBytes,
             triangle_count AS triangleCount, file_path AS filePath,
             thumb_path AS thumbPath, deleted_at AS deletedAt,
             is_watertight AS isWatertight,
             boundary_edges AS boundaryEdges,
             non_manifold_edges AS nonManifoldEdges,
             volume_mm3 AS volumeMm3,
             surface_area_mm2 AS surfaceAreaMm2,
             slice_status AS sliceStatus, slice_requested_at AS sliceRequestedAt,
             sliced_at AS slicedAt, slice_json AS sliceJson, slice_error AS sliceError,
             slice_layout AS sliceLayout, slice_settings AS sliceSettings,
             print_decision AS printDecision, print_note AS printNote, decided_at AS decidedAt,
             print_sent_at AS printSentAt, print_sent_json AS printSentJson
      FROM quote_files
      WHERE quote_id IN (${rows.map(() => '?').join(',') || "''"})
      ORDER BY created_at ASC
    `).all(...rows.map((q) => q.id));

    const allUsers = db.prepare(`
      SELECT COALESCE(withdrawn_email, email) AS email, name
      FROM users ORDER BY email ASC
    `).all();

    return {
      slicerEnabled: slicerConfigured(),
      printerEnabled: printerConfigured(),
      users: allUsers.map((u) => ({ email: u.email, name: u.name ?? '' })),
      quotes: rows.map((q) => ({
        id: q.id,
        userEmail: q.userEmail,
        userName: q.userName ?? '',
        phone: q.phone,
        name: q.name,
        status: q.status,
        answers: JSON.parse(q.answersJson),
        createdAt: q.createdAt,
        deletedAt: q.deletedAt,
        userWithdrawnAt: q.userWithdrawnAt,
        isFirst: !!q.isFirst,
        filamentG: q.filamentG,
        filamentM: q.filamentM,
        cost: q.cost,
        discount: q.discount,
        finalCost: q.finalCost,
        actualRevenue: q.actualRevenue,
        messageCount: q.messageCount,
        plate: plateView(q),
        comment: q.comment,
        files: files.filter((f) => f.quoteId === q.id).map((f) => ({
          id: f.id,
          filename: f.filename,
          sizeBytes: f.sizeBytes,
          triangleCount: f.triangleCount,
          hasModel: !!f.filePath && !f.deletedAt,
          deletedAt: f.deletedAt,
          stlUrl: f.filePath && !f.deletedAt ? `/uploads/${f.quoteId}/${f.id}.stl` : null,
          thumbUrl: f.thumbPath ? `/thumbs/${f.quoteId}/${f.id}.png` : null,
          isWatertight: f.isWatertight === null || f.isWatertight === undefined ? null : !!f.isWatertight,
          boundaryEdges: f.boundaryEdges ?? null,
          nonManifoldEdges: f.nonManifoldEdges ?? null,
          volumeMm3: f.volumeMm3 ?? null,
          surfaceAreaMm2: f.surfaceAreaMm2 ?? null,
          slice: sliceView(f),
          printDecision: f.printDecision ?? null,
          printNote: f.printNote ?? '',
          decidedAt: f.decidedAt ?? null,
          printSent: f.printSentAt ? { at: f.printSentAt, ...parseSlice(f.printSentJson) } : null,
        })),
      })),
    };
  });

  app.delete('/api/admin/quotes/:id', {
    preHandler: [requireAdmin, requireCsrfHeader],
  }, async (req, reply) => {
    const { id } = req.params;
    if (!isUlid(id)) return reply.code(400).send({ error: 'invalid id' });
    const db = openDatabase();
    const files = db.prepare('SELECT file_path, thumb_path FROM quote_files WHERE quote_id = ?').all(id);
    const res = db.prepare('DELETE FROM quotes WHERE id = ?').run(id);
    if (res.changes === 0) return reply.code(404).send({ error: 'not found' });
    for (const f of files) {
      if (f.file_path && insideDataDir(f.file_path)) { try { await fs.unlink(f.file_path); } catch {} }
      if (f.thumb_path && insideDataDir(f.thumb_path)) { try { await fs.unlink(f.thumb_path); } catch {} }
    }
    for (const sub of ['uploads', 'thumbs']) {
      const d = path.join(config.dataDir, sub, id);
      if (insideDataDir(d)) { try { await fs.rmdir(d); } catch {} }
    }
    await removeSlices(id);
    return { ok: true };
  });

  // Admin-entered quote calculation. Full replace of the six fields; an empty
  // or missing value clears the column. Numbers must be non-negative finite.
  app.patch('/api/admin/quotes/:id', {
    preHandler: [requireAdmin, requireCsrfHeader],
  }, async (req, reply) => {
    const { id } = req.params;
    if (!isUlid(id)) return reply.code(400).send({ error: 'invalid id' });
    const body = req.body ?? {};

    const parseNum = (v, int) => {
      if (v === null || v === undefined || v === '') return { ok: true, value: null };
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) return { ok: false };
      return { ok: true, value: int ? Math.round(n) : n };
    };
    const filamentG = parseNum(body.filamentG, false);
    const filamentM = parseNum(body.filamentM, false);
    const cost = parseNum(body.cost, true);
    const discount = parseNum(body.discount, true);
    const finalCost = parseNum(body.finalCost, true);
    if ([filamentG, filamentM, cost, discount, finalCost].some((r) => !r.ok)) {
      return reply.code(400).send({ error: '숫자 값이 올바르지 않습니다.' });
    }
    if (discount.value !== null && discount.value > 100) {
      return reply.code(400).send({ error: '할인율은 0~100% 범위여야 합니다.' });
    }
    let comment = body.comment;
    if (comment === undefined || comment === null || comment === '') comment = null;
    else {
      comment = String(comment);
      if (comment.length > 2000) return reply.code(400).send({ error: '코멘트가 너무 깁니다.' });
    }

    const db = openDatabase();
    const res = db.prepare(`
      UPDATE quotes
      SET filament_g = ?, filament_m = ?, cost = ?, discount = ?, final_cost = ?, comment = ?
      WHERE id = ?
    `).run(filamentG.value, filamentM.value, cost.value, discount.value, finalCost.value, comment, id);
    if (res.changes === 0) return reply.code(404).send({ error: 'not found' });
    return { ok: true };
  });

  // Correct the contact number the customer entered.
  app.put('/api/admin/quotes/:id/phone', {
    preHandler: [requireAdmin, requireCsrfHeader],
  }, async (req, reply) => {
    const { id } = req.params;
    if (!isUlid(id)) return reply.code(400).send({ error: 'invalid id' });
    if (!validPhone(req.body?.phone)) return reply.code(400).send({ error: '휴대폰 번호 형식이 올바르지 않습니다.' });
    const phone = formatPhone(req.body.phone);
    const db = openDatabase();
    const res = db.prepare('UPDATE quotes SET phone = ? WHERE id = ?').run(phone, id);
    if (res.changes === 0) return reply.code(404).send({ error: 'not found' });
    return { phone };
  });

  // Confirm the sale with the amount actually received; amount null undoes it.
  app.put('/api/admin/quotes/:id/revenue', {
    preHandler: [requireAdmin, requireCsrfHeader],
  }, async (req, reply) => {
    const { id } = req.params;
    if (!isUlid(id)) return reply.code(400).send({ error: 'invalid id' });
    const amount = req.body?.amount;
    if (amount !== null && (!Number.isSafeInteger(amount) || amount < 0)) {
      return reply.code(400).send({ error: '금액은 0 이상의 정수여야 합니다.' });
    }
    const db = openDatabase();
    const res = db.prepare('UPDATE quotes SET actual_revenue = ? WHERE id = ?').run(amount, id);
    if (res.changes === 0) return reply.code(404).send({ error: 'not found' });
    return { ok: true };
  });

  // Send an admin-composed SMS to the quote's contact number via Naver SENS.
  app.post('/api/admin/quotes/:id/send-sms', {
    preHandler: [requireAdmin, requireCsrfHeader],
    config: { rateLimit: { max: 30, timeWindow: '1 hour' } },
  }, async (req, reply) => {
    const { id } = req.params;
    if (!isUlid(id)) return reply.code(400).send({ error: 'invalid id' });

    const channel = req.body?.channel === 'alimtalk' ? 'alimtalk' : 'sms';
    const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    if (!message) return reply.code(400).send({ error: '메시지를 입력해주세요.' });
    if (smsByteLength(message) > 2000) {
      return reply.code(400).send({ error: '메시지가 너무 깁니다 (LMS 2000바이트 초과).' });
    }
    const kind = typeof req.body?.kind === 'string' ? req.body.kind.slice(0, 40) : '수동';

    const db = openDatabase();
    const quote = db.prepare('SELECT phone, name FROM quotes WHERE id = ?').get(id);
    if (!quote) return reply.code(404).send({ error: 'not found' });
    const digits = String(quote.phone || '').replace(/\D/g, '');
    if (digits.length < 9) return reply.code(400).send({ error: '전화번호가 올바르지 않습니다.' });

    let result;
    let msgType;
    if (channel === 'alimtalk') {
      if (!alimtalkConfigured()) return reply.code(400).send({ error: '알림톡이 설정되지 않았습니다.' });
      const templateCode = typeof req.body?.templateCode === 'string' ? req.body.templateCode.trim() : '';
      if (!templateCode) return reply.code(400).send({ error: '알림톡 템플릿을 선택해주세요.' });
      // Buttons come from the NCP-registered template (fixed links), never the client.
      const tpls = await getAlimtalkTemplates(req.log);
      const tpl = tpls.find((t) => t.code === templateCode);
      result = await sendAlimtalk(req.log, { to: digits, templateCode, content: message, buttons: tpl?.buttons || [] });
      msgType = '알림톡';
    } else {
      if (!sensConfigured()) return reply.code(400).send({ error: 'SMS가 설정되지 않았습니다.' });
      result = await sendSms(req.log, { to: digits, content: message });
      msgType = smsByteLength(message) > 90 ? 'LMS' : 'SMS';
    }
    recordSmsLog(db, {
      quoteId: id, name: quote.name, phone: quote.phone, kind,
      msgType, result,
    });
    if (!result.ok) {
      req.log.warn({ quoteId: id, phone: maskPhone(quote.phone), channel, status: result.status }, 'admin message send failed');
      return reply.code(502).send({ error: `${channel === 'alimtalk' ? '알림톡' : 'SMS'} 전송 실패 (${result.status || 'network'})` });
    }
    req.log.info({ quoteId: id, phone: maskPhone(quote.phone), channel }, 'admin message sent');
    return { ok: true };
  });

  // Admin send log + simple stats, or one quote's messages with ?quoteId=.
  // Bodies are read one by one from the route below.
  app.get('/api/admin/sms-log', { preHandler: requireAdmin }, async (req) => {
    const db = openDatabase();
    const quoteId = typeof req.query?.quoteId === 'string' ? req.query.quoteId : null;
    const entries = db.prepare(`
      SELECT id, quote_id AS quoteId, name, phone, kind, msg_type AS msgType,
             ok, status_code AS statusCode, created_at AS createdAt
      FROM sms_log WHERE ? IS NULL OR quote_id = ? ORDER BY created_at DESC LIMIT 200
    `).all(quoteId, quoteId).map((r) => ({ ...r, ok: !!r.ok }));
    if (quoteId) return { entries };
    const agg = db.prepare('SELECT COUNT(*) AS total, COALESCE(SUM(ok), 0) AS ok FROM sms_log').get();
    const total = agg.total ?? 0;
    const ok = agg.ok ?? 0;
    return { stats: { total, ok, fail: total - ok }, entries };
  });

  // Body and delivery result of one sent message, read from SENS. Older rows may
  // still hold a stored body, shown when SENS no longer has the message.
  app.get('/api/admin/sms-log/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params;
    if (!isUlid(id)) return reply.code(400).send({ error: 'invalid id' });
    const row = openDatabase().prepare(`
      SELECT phone, msg_type AS msgType, content, request_id AS requestId, created_at AS createdAt
      FROM sms_log WHERE id = ?
    `).get(id);
    if (!row) return reply.code(404).send({ error: 'not found' });
    const expired = Date.now() - row.createdAt > SENS_RETENTION_MS;
    const found = expired ? null : await lookupMessage(req.log, row);
    return found ?? { content: row.content, status: null, expired };
  });

  // Confirmed revenue per KST month the quote was received in, plus the off-site
  // sums. Quotes the customer deleted count too: paid ones get deleted after pickup.
  app.get('/api/admin/revenue', { preHandler: requireAdmin }, async () => {
    const db = openDatabase();
    const months = new Map();
    const at = (month) => {
      if (!months.has(month)) months.set(month, { month, orders: 0, site: 0, offsite: 0 });
      return months.get(month);
    };
    const site = db.prepare(`
      SELECT strftime('%Y-%m', created_at / 1000, 'unixepoch', '+9 hours') AS month,
             COUNT(*) AS orders, SUM(actual_revenue) AS amount
      FROM quotes WHERE actual_revenue > 0
      GROUP BY month
    `).all();
    for (const r of site) Object.assign(at(r.month), { orders: r.orders, site: r.amount });
    for (const r of db.prepare('SELECT month, amount FROM offsite_revenue').all()) at(r.month).offsite = r.amount;
    return { months: [...months.values()].sort((a, b) => a.month.localeCompare(b.month)) };
  });

  app.put('/api/admin/revenue/offsite/:month', {
    preHandler: [requireAdmin, requireCsrfHeader],
  }, async (req, reply) => {
    const { month } = req.params;
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return reply.code(400).send({ error: 'invalid month' });
    const amount = Number(req.body?.amount ?? 0);
    if (!Number.isSafeInteger(amount) || amount < 0) {
      return reply.code(400).send({ error: '금액은 0 이상의 정수여야 합니다.' });
    }
    const db = openDatabase();
    if (amount === 0) db.prepare('DELETE FROM offsite_revenue WHERE month = ?').run(month);
    else {
      db.prepare(`
        INSERT INTO offsite_revenue (month, amount) VALUES (?, ?)
        ON CONFLICT(month) DO UPDATE SET amount = excluded.amount
      `).run(month, amount);
    }
    return { ok: true };
  });

  // Member list with per-user stats (signup, quote count, confirmed revenue).
  app.get('/api/admin/members', { preHandler: requireAdmin }, async () => {
    const db = openDatabase();
    const rows = db.prepare(`
      SELECT u.id, COALESCE(u.withdrawn_email, u.email) AS email, u.name,
             u.created_at AS createdAt, u.withdrawn_at AS withdrawnAt,
             (SELECT COUNT(*) FROM quotes q WHERE q.user_id = u.id AND q.deleted_at IS NULL) AS quoteCount,
             (SELECT COALESCE(SUM(actual_revenue), 0) FROM quotes q WHERE q.user_id = u.id) AS revenue
      FROM users u
      ORDER BY u.created_at DESC
    `).all();
    return {
      members: rows.map((m) => ({
        email: m.email,
        name: m.name ?? '',
        createdAt: m.createdAt,
        withdrawn: !!m.withdrawnAt,
        quoteCount: m.quoteCount,
        revenue: m.revenue,
      })),
    };
  });

  app.get('/api/admin/backfill/list', { preHandler: requireAdmin }, async (req) => {
    // ?all=1 forces thumbnail regeneration for every model (e.g. re-render after
    // an orientation change), not just files missing a thumbnail.
    const force = req.query?.all === '1';
    const db = openDatabase();
    const rows = db.prepare(`
      SELECT qf.id, qf.quote_id AS quoteId, qf.filename,
             qf.file_path AS filePath,
             qf.thumb_path AS thumbPath,
             qf.is_watertight AS isWatertight,
             qf.volume_mm3 AS volumeMm3,
             qf.surface_area_mm2 AS surfaceAreaMm2
      FROM quote_files qf
      JOIN quotes q ON q.id = qf.quote_id
      WHERE qf.deleted_at IS NULL
        AND qf.file_path IS NOT NULL
        AND q.deleted_at IS NULL
      ORDER BY qf.created_at ASC
    `).all();

    const files = [];
    for (const r of rows) {
      let thumbStale = false;
      if (r.thumbPath) {
        const w = await readPngWidth(r.thumbPath);
        thumbStale = w !== null && w < BACKFILL_THUMB_DIM;
      }
      const missingThumb = !r.thumbPath || thumbStale;
      const missingWatertight = r.isWatertight === null || r.isWatertight === undefined;
      const missingVolume = r.volumeMm3 === null || r.volumeMm3 === undefined;
      const missingSurface = r.surfaceAreaMm2 === null || r.surfaceAreaMm2 === undefined;
      if (!force && !missingThumb && !missingWatertight && !missingVolume && !missingSurface) continue;
      files.push({
        quoteId: r.quoteId,
        fileId: r.id,
        filename: r.filename,
        stlUrl: `/uploads/${r.quoteId}/${r.id}.stl`,
        missingThumb: force || missingThumb,
        missingWatertight,
        missingVolume,
        missingSurface,
      });
    }
    return { files };
  });

  app.post('/api/admin/backfill/update/:quoteId/:fileId', {
    preHandler: [requireAdmin, requireCsrfHeader],
  }, async (req, reply) => {
    const { quoteId, fileId } = req.params;
    if (!isUlid(quoteId) || !isUlid(fileId)) return reply.code(400).send({ error: 'invalid id' });
    const db = openDatabase();
    const existing = db.prepare(`
      SELECT file_path AS filePath
      FROM quote_files
      WHERE id = ? AND quote_id = ? AND deleted_at IS NULL
    `).get(fileId, quoteId);
    if (!existing || !existing.filePath) return reply.code(404).send({ error: 'not found' });

    let newThumbPath = null;
    let watertight = null;
    let volumeMm3 = null;
    let surfaceAreaMm2 = null;

    try {
      for await (const part of req.parts()) {
        if (part.type === 'field' && part.fieldname === 'watertight') {
          const value = typeof part.value === 'string' ? part.value : '';
          try {
            const data = JSON.parse(value);
            if (typeof data.isWatertight === 'boolean') {
              watertight = {
                isWatertight: data.isWatertight,
                boundaryEdges: Number.isFinite(data.boundaryEdges) ? Math.max(0, Math.trunc(data.boundaryEdges)) : 0,
                nonManifoldEdges: Number.isFinite(data.nonManifoldEdges) ? Math.max(0, Math.trunc(data.nonManifoldEdges)) : 0,
              };
            }
            if (Number.isFinite(data.volume) && data.volume >= 0) volumeMm3 = data.volume;
            if (Number.isFinite(data.surfaceArea) && data.surfaceArea >= 0) surfaceAreaMm2 = data.surfaceArea;
          } catch { /* ignore malformed */ }
          continue;
        }
        if (part.fieldname === 'thumb') {
          const chunks = [];
          let size = 0;
          let overflow = false;
          for await (const chunk of part.file) {
            size += chunk.length;
            if (size > BACKFILL_THUMB_MAX) { overflow = true; break; }
            chunks.push(chunk);
          }
          if (overflow) {
            req.log.warn({ fileId, size }, 'backfill thumb too large, discarded');
            continue;
          }
          const buf = Buffer.concat(chunks);
          if (!backfillValidatePng(buf)) {
            req.log.warn({ fileId }, 'backfill thumb validation failed');
            continue;
          }
          const thumbsBase = path.join(config.dataDir, 'thumbs', quoteId);
          await fs.mkdir(thumbsBase, { recursive: true });
          const target = path.join(thumbsBase, `${fileId}.png`);
          await fs.writeFile(target, buf);
          newThumbPath = target;
          continue;
        }
        part.file?.resume();
      }
    } catch (err) {
      req.log.warn({ err }, 'backfill multipart parsing failed');
      return reply.code(400).send({ error: 'upload error' });
    }

    if (!newThumbPath && !watertight && volumeMm3 === null && surfaceAreaMm2 === null) {
      return reply.code(400).send({ error: 'nothing to update' });
    }

    const tx = db.transaction(() => {
      if (newThumbPath) {
        db.prepare('UPDATE quote_files SET thumb_path = ? WHERE id = ? AND quote_id = ?')
          .run(newThumbPath, fileId, quoteId);
      }
      if (watertight) {
        db.prepare(`
          UPDATE quote_files
          SET is_watertight = ?, boundary_edges = ?, non_manifold_edges = ?
          WHERE id = ? AND quote_id = ?
        `).run(
          watertight.isWatertight ? 1 : 0,
          watertight.boundaryEdges,
          watertight.nonManifoldEdges,
          fileId, quoteId,
        );
      }
      if (volumeMm3 !== null) {
        db.prepare('UPDATE quote_files SET volume_mm3 = ? WHERE id = ? AND quote_id = ?')
          .run(volumeMm3, fileId, quoteId);
      }
      if (surfaceAreaMm2 !== null) {
        db.prepare('UPDATE quote_files SET surface_area_mm2 = ? WHERE id = ? AND quote_id = ?')
          .run(surfaceAreaMm2, fileId, quoteId);
      }
    });
    tx();

    return { ok: true, updated: { thumb: !!newThumbPath, watertight: !!watertight, volume: volumeMm3 !== null, surface: surfaceAreaMm2 !== null } };
  });

  app.delete('/api/admin/quotes/:id/files/:fileId/model', {
    preHandler: [requireAdmin, requireCsrfHeader],
  }, async (req, reply) => {
    const { id, fileId } = req.params;
    if (!isUlid(id) || !isUlid(fileId)) return reply.code(400).send({ error: 'invalid id' });
    const db = openDatabase();
    const row = db.prepare(`
      SELECT file_path, thumb_path FROM quote_files WHERE id = ? AND quote_id = ?
    `).get(fileId, id);
    if (!row) return reply.code(404).send({ error: 'not found' });
    if (row.file_path && insideDataDir(row.file_path)) {
      try { await fs.unlink(row.file_path); } catch { /* ignore */ }
    }
    if (row.thumb_path && insideDataDir(row.thumb_path)) {
      try { await fs.unlink(row.thumb_path); } catch { /* ignore */ }
    }
    db.prepare(`
      UPDATE quote_files SET file_path = NULL, thumb_path = NULL, deleted_at = ? WHERE id = ?
    `).run(Date.now(), fileId);
    // The sliced .gcode.3mf are derived from the model; remove them with it.
    await removeSlices(id, fileId);
    await dropPlate(db, id);
    return { ok: true };
  });

  // Slice state of a few files, polled by the admin page while any of them is
  // queued or running (so results show up without a reload).
  app.get('/api/admin/slices', { preHandler: requireAdmin }, async (req, reply) => {
    const ids = String(req.query.ids || '').split(',').filter(Boolean);
    const quoteIds = String(req.query.quotes || '').split(',').filter(Boolean);
    if ((!ids.length && !quoteIds.length) || ids.length > 200 || quoteIds.length > 200
      || !ids.every(isUlid) || !quoteIds.every(isUlid)) {
      return reply.code(400).send({ error: 'invalid ids' });
    }
    const plates = quoteIds.length ? openDatabase().prepare(`
      SELECT id, plate_status AS plateStatus, plate_requested_at AS plateRequestedAt, plated_at AS platedAt,
             plate_json AS plateJson, plate_error AS plateError, plate_layout AS plateLayout,
             plate_print_sent_at AS platePrintSentAt, plate_print_sent_json AS platePrintSentJson,
             plate_settings AS plateSettings
      FROM quotes WHERE id IN (${quoteIds.map(() => '?').join(',')})
    `).all(...quoteIds).map((q) => ({ quoteId: q.id, plate: plateView(q) })) : [];
    if (!ids.length) return { files: [], plates };
    const rows = openDatabase().prepare(`
      SELECT id, quote_id AS quoteId,
             slice_status AS sliceStatus, slice_requested_at AS sliceRequestedAt,
             sliced_at AS slicedAt, slice_json AS sliceJson, slice_error AS sliceError,
             slice_layout AS sliceLayout, slice_settings AS sliceSettings
      FROM quote_files
      WHERE id IN (${ids.map(() => '?').join(',')})
    `).all(...ids);
    return { files: rows.map((f) => ({ id: f.id, quoteId: f.quoteId, slice: sliceView(f) })), plates };
  });

  app.post('/api/admin/quotes/:id/files/:fileId/slice', {
    preHandler: [requireAdmin, requireCsrfHeader],
  }, async (req, reply) => {
    const { id, fileId } = req.params;
    if (!isUlid(id) || !isUlid(fileId)) return reply.code(400).send({ error: 'invalid id' });
    if (!slicerConfigured()) return reply.code(503).send({ error: '슬라이서가 설정되지 않았습니다.' });
    const db = openDatabase();
    const row = db.prepare(`
      SELECT slice_status AS status, file_path AS filePath, deleted_at AS deletedAt
      FROM quote_files WHERE id = ? AND quote_id = ?
    `).get(fileId, id);
    if (!row) return reply.code(404).send({ error: 'not found' });
    if (!row.filePath || row.deletedAt) return reply.code(410).send({ error: '원본 파일이 없습니다.' });
    if (row.status === 'pending' || row.status === 'running') {
      return reply.code(409).send({ error: '이미 슬라이싱 대기 중이거나 진행 중입니다.' });
    }
    enqueueSlices(db, [fileId]);
    return { ok: true };
  });

  // Re-slice with the placement chosen in the web layout editor.
  app.post('/api/admin/quotes/:id/files/:fileId/layout', {
    preHandler: [requireAdmin, requireCsrfHeader],
  }, async (req, reply) => {
    const { id, fileId } = req.params;
    if (!isUlid(id) || !isUlid(fileId)) return reply.code(400).send({ error: 'invalid id' });
    if (!slicerConfigured()) return reply.code(503).send({ error: '슬라이서가 설정되지 않았습니다.' });
    const body = req.body || {};
    const objects = Array.isArray(body.objects) ? body.objects : null;
    if (!objects || objects.length === 0 || objects.length > 500) return reply.code(400).send({ error: 'invalid layout' });
    const layout = { arrange: !!body.arrange, objects: [] };
    for (const o of objects) {
      const index = Number(o?.index);
      const matrix = Array.isArray(o?.matrix) ? o.matrix.map(Number) : [];
      if (!Number.isInteger(index) || index < 1 || matrix.length !== 16 || !matrix.every(Number.isFinite)) {
        return reply.code(400).send({ error: 'invalid layout' });
      }
      layout.objects.push({ index, matrix });
    }
    const db = openDatabase();
    const row = db.prepare(`
      SELECT slice_status AS status, file_path AS filePath, deleted_at AS deletedAt
      FROM quote_files WHERE id = ? AND quote_id = ?
    `).get(fileId, id);
    if (!row) return reply.code(404).send({ error: 'not found' });
    if (!row.filePath || row.deletedAt) return reply.code(410).send({ error: '원본 파일이 없습니다.' });
    if (row.status === 'pending' || row.status === 'running') {
      return reply.code(409).send({ error: '이미 슬라이싱 대기 중이거나 진행 중입니다.' });
    }
    enqueueSlices(db, [fileId], layout);
    return { ok: true };
  });

  // Re-slice with explored candidates the admin picked: {objects: {"1": "B"}}.
  app.post('/api/admin/quotes/:id/files/:fileId/choose', {
    preHandler: [requireAdmin, requireCsrfHeader],
  }, async (req, reply) => {
    const { id, fileId } = req.params;
    if (!isUlid(id) || !isUlid(fileId)) return reply.code(400).send({ error: 'invalid id' });
    if (!slicerConfigured()) return reply.code(503).send({ error: '슬라이서가 설정되지 않았습니다.' });
    const objects = req.body?.objects;
    const entries = objects && typeof objects === 'object' ? Object.entries(objects) : [];
    if (!entries.length || entries.length > 500
      || !entries.every(([k, v]) => /^\d{1,3}$/.test(k) && typeof v === 'string' && /^[A-Z]$/.test(v))) {
      return reply.code(400).send({ error: 'invalid choice' });
    }
    const db = openDatabase();
    const row = db.prepare(`
      SELECT slice_status AS status, slice_json AS sliceJson, file_path AS filePath, deleted_at AS deletedAt
      FROM quote_files WHERE id = ? AND quote_id = ?
    `).get(fileId, id);
    if (!row) return reply.code(404).send({ error: 'not found' });
    if (!row.filePath || row.deletedAt) return reply.code(410).send({ error: '원본 파일이 없습니다.' });
    if (row.status === 'pending' || row.status === 'running') {
      return reply.code(409).send({ error: '이미 슬라이싱 대기 중이거나 진행 중입니다.' });
    }
    const infos = parseSlice(row.sliceJson)?.objects || [];
    const chosenKeys = new Set(entries.map(([k]) => k));
    const manual = infos.filter((o) => o.chosen_by === 'manual' && !chosenKeys.has(String(o.index)));
    if (manual.length) {
      return reply.code(409).send({
        error: `${manual.map((o) => `#${o.index}`).join(', ')}은(는) 직접 배치한 객체라 후보로 바꾸면 배치가 사라집니다. 배치 편집에서 바꿔주세요.`,
      });
    }
    for (const [k, v] of entries) {
      const info = infos.find((o) => String(o.index) === k);
      if (!info?.candidates?.some((c) => c.id === v && c.feasible && c.transform)) {
        return reply.code(400).send({ error: `#${k} 후보 ${v}는 고를 수 없습니다.` });
      }
    }
    enqueueSlices(db, [fileId], { choose: Object.fromEntries(entries) });
    return { ok: true };
  });

  app.put('/api/admin/quotes/:id/files/:fileId/decision', {
    preHandler: [requireAdmin, requireCsrfHeader],
  }, async (req, reply) => {
    const { id, fileId } = req.params;
    if (!isUlid(id) || !isUlid(fileId)) return reply.code(400).send({ error: 'invalid id' });
    const { decision, note } = req.body || {};
    if (decision !== null && !PRINT_DECISIONS.has(decision)) return reply.code(400).send({ error: 'invalid decision' });
    const res = openDatabase().prepare(`
      UPDATE quote_files SET print_decision = ?, print_note = ?, decided_at = ?
      WHERE id = ? AND quote_id = ?
    `).run(decision, String(note ?? '').slice(0, 1000), decision ? Date.now() : null, fileId, id);
    if (res.changes === 0) return reply.code(404).send({ error: 'not found' });
    return { ok: true };
  });

  app.get('/api/admin/printer', { preHandler: requireAdmin }, async () => {
    try {
      return await printerStatus();
    } catch (err) {
      return { configured: true, error: String(err?.message || err) };
    }
  });

  // Upload the sliced project to the printer and start it. Only for files the
  // admin approved for printing; the UI also asks to confirm the plate is clear.
  app.post('/api/admin/quotes/:id/files/:fileId/print', {
    preHandler: [requireAdmin, requireCsrfHeader],
  }, async (req, reply) => {
    const { id, fileId } = req.params;
    if (!isUlid(id) || !isUlid(fileId)) return reply.code(400).send({ error: 'invalid id' });
    if (!printerConfigured()) return reply.code(503).send({ error: '프린터 연동이 설정되지 않았습니다.' });
    const { profile, plate, tray, bedLeveling, timelapse } = req.body || {};
    if (!['0.20', '0.08'].includes(profile)) return reply.code(400).send({ error: 'invalid profile' });
    const db = openDatabase();
    const row = db.prepare(`
      SELECT filename, slice_status AS sliceStatus, slice_json AS sliceJson, print_decision AS printDecision
      FROM quote_files WHERE id = ? AND quote_id = ? AND deleted_at IS NULL
    `).get(fileId, id);
    if (!row) return reply.code(404).send({ error: 'not found' });
    if (row.printDecision !== 'approved') return reply.code(409).send({ error: '출력 승인된 파일만 보낼 수 있습니다.' });
    const sliced = row.sliceStatus === 'done' ? parseSlice(row.sliceJson)?.profiles?.[profile] : null;
    if (!sliced?.file) return reply.code(409).send({ error: '슬라이싱 결과가 없습니다.' });
    const plateNo = Number(plate) || 1;
    if (!Number.isInteger(plateNo) || plateNo < 1 || plateNo > (Number(sliced.plates) || 1)) {
      return reply.code(400).send({ error: 'invalid plate' });
    }
    if (!Number.isInteger(tray)) return reply.code(400).send({ error: 'invalid tray' });
    try {
      const { name } = await sendToPrinter({
        quoteId: id, fileId, filename: row.filename, profile, plate: plateNo, tray,
        bedLeveling: bedLeveling !== false, timelapse: !!timelapse,
      });
      const sent = { profile, plate: plateNo, tray, name };
      db.prepare('UPDATE quote_files SET print_sent_at = ?, print_sent_json = ? WHERE id = ?')
        .run(Date.now(), JSON.stringify(sent), fileId);
      req.log.info({ fileId, ...sent }, 'printer: job sent');
      return { ok: true, ...sent };
    } catch (err) {
      req.log.warn({ fileId, err: err?.message }, 'printer: send failed');
      return reply.code(502).send({ error: String(err?.message || err) });
    }
  });

  // Slicing settings ({infill: 0-100, or null for the preset's}); re-slices
  // with the same placement so only the settings change.
  function parseSettings(body) {
    const v = body?.infill;
    if (v === null || v === undefined || v === '') return { settings: null };
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0 || n > 100) return { error: '채우기 밀도는 0~100 사이 정수로 입력해주세요.' };
    return { settings: { infill: n } };
  }

  app.post('/api/admin/quotes/:id/files/:fileId/settings', {
    preHandler: [requireAdmin, requireCsrfHeader],
  }, async (req, reply) => {
    const { id, fileId } = req.params;
    if (!isUlid(id) || !isUlid(fileId)) return reply.code(400).send({ error: 'invalid id' });
    if (!slicerConfigured()) return reply.code(503).send({ error: '슬라이서가 설정되지 않았습니다.' });
    const { settings, error } = parseSettings(req.body);
    if (error) return reply.code(400).send({ error });
    const db = openDatabase();
    const row = db.prepare(`
      SELECT slice_status AS status, file_path AS filePath, deleted_at AS deletedAt
      FROM quote_files WHERE id = ? AND quote_id = ?
    `).get(fileId, id);
    if (!row) return reply.code(404).send({ error: 'not found' });
    if (!row.filePath || row.deletedAt) return reply.code(410).send({ error: '원본 파일이 없습니다.' });
    if (row.status === 'pending' || row.status === 'running') {
      return reply.code(409).send({ error: '이미 슬라이싱 대기 중이거나 진행 중입니다.' });
    }
    db.prepare('UPDATE quote_files SET slice_settings = ? WHERE id = ?')
      .run(settings ? JSON.stringify(settings) : null, fileId);
    // the worker falls back to a full run when there is no previous placement
    enqueueSlices(db, [fileId], { reuse: true });
    return { ok: true };
  });

  app.post('/api/admin/quotes/:id/plate/settings', {
    preHandler: [requireAdmin, requireCsrfHeader],
  }, async (req, reply) => {
    const { id } = req.params;
    if (!isUlid(id)) return reply.code(400).send({ error: 'invalid id' });
    if (!slicerConfigured()) return reply.code(503).send({ error: '슬라이서가 설정되지 않았습니다.' });
    const { settings, error } = parseSettings(req.body);
    if (error) return reply.code(400).send({ error });
    const db = openDatabase();
    const row = db.prepare('SELECT plate_status AS status, plate_layout AS layout FROM quotes WHERE id = ? AND deleted_at IS NULL').get(id);
    if (!row) return reply.code(404).send({ error: 'not found' });
    if (row.status === 'pending' || row.status === 'running') {
      return reply.code(409).send({ error: '이미 대기 중이거나 진행 중입니다.' });
    }
    db.prepare('UPDATE quotes SET plate_settings = ? WHERE id = ?').run(settings ? JSON.stringify(settings) : null, id);
    enqueuePlate(db, id, row.layout ? JSON.parse(row.layout) : null); // keep a manual plate layout
    return { ok: true };
  });

  // ── Shared plate: all model files of a quote arranged together ──────────
  function plateRow(db, id) {
    return db.prepare(`
      SELECT plate_status AS status, plate_json AS json,
             (SELECT COUNT(*) FROM quote_files WHERE quote_id = quotes.id AND file_path IS NOT NULL AND deleted_at IS NULL) AS models
      FROM quotes WHERE id = ? AND deleted_at IS NULL
    `).get(id);
  }

  app.post('/api/admin/quotes/:id/plate', {
    preHandler: [requireAdmin, requireCsrfHeader],
  }, async (req, reply) => {
    const { id } = req.params;
    if (!isUlid(id)) return reply.code(400).send({ error: 'invalid id' });
    if (!slicerConfigured()) return reply.code(503).send({ error: '슬라이서가 설정되지 않았습니다.' });
    const db = openDatabase();
    const row = plateRow(db, id);
    if (!row) return reply.code(404).send({ error: 'not found' });
    if (row.models < 2) return reply.code(409).send({ error: '모델 파일이 2개 이상이어야 합칠 수 있습니다.' });
    if (row.status === 'pending' || row.status === 'running') {
      return reply.code(409).send({ error: '이미 대기 중이거나 진행 중입니다.' });
    }
    let layout = null;
    if (req.body?.layout) {
      const objects = Array.isArray(req.body.layout.objects) ? req.body.layout.objects : null;
      if (!objects || objects.length === 0 || objects.length > 500) return reply.code(400).send({ error: 'invalid layout' });
      layout = { arrange: !!req.body.layout.arrange, objects: [] };
      for (const o of objects) {
        const index = Number(o?.index);
        const matrix = Array.isArray(o?.matrix) ? o.matrix.map(Number) : [];
        if (!Number.isInteger(index) || index < 1 || matrix.length !== 16 || !matrix.every(Number.isFinite)) {
          return reply.code(400).send({ error: 'invalid layout' });
        }
        layout.objects.push({ index, matrix });
      }
    }
    enqueuePlate(db, id, layout);
    return { ok: true };
  });

  // Print the shared plate: every model file of the quote must be approved.
  app.post('/api/admin/quotes/:id/plate/print', {
    preHandler: [requireAdmin, requireCsrfHeader],
  }, async (req, reply) => {
    const { id } = req.params;
    if (!isUlid(id)) return reply.code(400).send({ error: 'invalid id' });
    if (!printerConfigured()) return reply.code(503).send({ error: '프린터 연동이 설정되지 않았습니다.' });
    const { profile, plate, tray, bedLeveling, timelapse } = req.body || {};
    if (!['0.20', '0.08'].includes(profile)) return reply.code(400).send({ error: 'invalid profile' });
    const db = openDatabase();
    const row = plateRow(db, id);
    if (!row) return reply.code(404).send({ error: 'not found' });
    const unapproved = db.prepare(`
      SELECT COUNT(*) AS n FROM quote_files
      WHERE quote_id = ? AND file_path IS NOT NULL AND deleted_at IS NULL AND COALESCE(print_decision, '') <> 'approved'
    `).get(id).n;
    if (unapproved) return reply.code(409).send({ error: `출력 승인되지 않은 파일이 ${unapproved}개 있습니다.` });
    const sliced = row.status === 'done' ? parseSlice(row.json)?.profiles?.[profile] : null;
    if (!sliced?.file) return reply.code(409).send({ error: '합친 슬라이싱 결과가 없습니다.' });
    const plateNo = Number(plate) || 1;
    if (!Number.isInteger(plateNo) || plateNo < 1 || plateNo > (Number(sliced.plates) || 1)) {
      return reply.code(400).send({ error: 'invalid plate' });
    }
    if (!Number.isInteger(tray)) return reply.code(400).send({ error: 'invalid tray' });
    try {
      const { name } = await sendToPrinter({
        quoteId: id, fileId: 'plate', filename: `견적${id.slice(-8)}_한판`, profile, plate: plateNo, tray,
        bedLeveling: bedLeveling !== false, timelapse: !!timelapse,
      });
      const sent = { profile, plate: plateNo, tray, name };
      db.prepare('UPDATE quotes SET plate_print_sent_at = ?, plate_print_sent_json = ? WHERE id = ?')
        .run(Date.now(), JSON.stringify(sent), id);
      req.log.info({ quoteId: id, plate: true, ...sent }, 'printer: job sent');
      return { ok: true, ...sent };
    } catch (err) {
      req.log.warn({ quoteId: id, err: err?.message }, 'printer: send failed');
      return reply.code(502).send({ error: String(err?.message || err) });
    }
  });

  app.get('/slices/:quoteId/:fileId/*', { preHandler: requireAdmin }, async (req, reply) => {
    const { quoteId, fileId } = req.params;
    const name = req.params['*'];
    if (!isUlid(quoteId) || !(isUlid(fileId) || fileId === 'plate') || !SLICE_ARTIFACT.test(name)) {
      return reply.code(400).send('invalid');
    }
    const file = path.join(slicesDir(quoteId, fileId), name);
    try { await fs.access(file); } catch { return reply.code(404).send('not found'); }
    if (name.endsWith('.stl')) {
      reply.header('content-type', 'application/octet-stream');
    } else {
      const row = fileId === 'plate' ? null : openDatabase().prepare('SELECT filename FROM quote_files WHERE id = ?').get(fileId);
      const base = fileId === 'plate' ? `견적${quoteId.slice(-8)}_한판` : (row?.filename || fileId).replace(/\.(stl|3mf)$/i, '');
      reply.header('content-type', 'application/octet-stream');
      reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(`${base}_${path.basename(name)}`)}`);
    }
    reply.header('cache-control', 'private, max-age=0, no-store');
    return reply.send(fsSync.createReadStream(file));
  });

  app.get('/api/admin/form-fields', { preHandler: requireAdmin }, async () => {
    const db = openDatabase();
    const rows = db.prepare(`
      SELECT id, display_order AS displayOrder, type, label, required, options_json AS optionsJson
      FROM form_fields
      ORDER BY display_order ASC
    `).all().map((r) => ({
      ...r,
      required: !!r.required,
      options: r.optionsJson ? JSON.parse(r.optionsJson) : null,
    }));
    return { fields: rows };
  });

  app.post('/api/admin/form-fields', {
    preHandler: [requireAdmin, requireCsrfHeader],
  }, async (req, reply) => {
    const { type, label, required, displayOrder, options } = req.body ?? {};
    if (!FIELD_TYPES.has(type)) return reply.code(400).send({ error: 'invalid type' });
    if (!label) return reply.code(400).send({ error: 'label required' });
    const db = openDatabase();
    const id = ulid();
    db.prepare(`
      INSERT INTO form_fields (id, display_order, type, label, required, options_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      id,
      Number(displayOrder ?? 0),
      String(type),
      String(label),
      required ? 1 : 0,
      options ? JSON.stringify(options) : null,
    );
    return { id };
  });

  app.put('/api/admin/form-fields/:id', {
    preHandler: [requireAdmin, requireCsrfHeader],
  }, async (req, reply) => {
    const { id } = req.params;
    if (!isUlid(id)) return reply.code(400).send({ error: 'invalid id' });
    const { type, label, required, displayOrder, options } = req.body ?? {};
    if (type !== undefined && !FIELD_TYPES.has(type)) {
      return reply.code(400).send({ error: 'invalid type' });
    }
    const db = openDatabase();
    const res = db.prepare(`
      UPDATE form_fields
      SET display_order = ?, type = ?, label = ?, required = ?, options_json = ?
      WHERE id = ?
    `).run(
      Number(displayOrder ?? 0),
      String(type ?? 'text'),
      String(label ?? ''),
      required ? 1 : 0,
      options ? JSON.stringify(options) : null,
      id,
    );
    if (res.changes === 0) return reply.code(404).send({ error: 'not found' });
    return { ok: true };
  });

  app.delete('/api/admin/form-fields/:id', {
    preHandler: [requireAdmin, requireCsrfHeader],
  }, async (req, reply) => {
    const { id } = req.params;
    if (!isUlid(id)) return reply.code(400).send({ error: 'invalid id' });
    const db = openDatabase();
    const res = db.prepare('DELETE FROM form_fields WHERE id = ?').run(id);
    if (res.changes === 0) return reply.code(404).send({ error: 'not found' });
    return { ok: true };
  });

  // Live AlimTalk templates from NCP (code, name, content, buttons, status).
  app.get('/api/admin/alimtalk-templates', { preHandler: requireAdmin }, async (req) => {
    if (!alimtalkConfigured()) return { configured: false, templates: [] };
    const refresh = req.query?.refresh === '1' || req.query?.refresh === 'true';
    const templates = await getAlimtalkTemplates(req.log, refresh);
    return { configured: true, templates };
  });

  app.get('/api/admin/settings', { preHandler: requireAdmin }, async () => {
    const db = openDatabase();
    const rows = db.prepare('SELECT key, value FROM settings').all();
    const out = {};
    for (const r of rows) out[r.key] = r.value;
    return {
      settings: out,
      capabilities: {
        sms: sensConfigured(),
        alimtalk: alimtalkConfigured(),
        plusFriendId: config.bizMessage.plusFriendId || '',
      },
    };
  });

  app.put('/api/admin/settings', {
    preHandler: [requireAdmin, requireCsrfHeader],
  }, async (req, reply) => {
    const db = openDatabase();
    const body = req.body ?? {};
    const allowed = new Set([
      'camera_enabled', 'camera_status_enabled', 'home_html', 'est_wall_mm', 'est_infill_pct', 'est_price_per_m',
      'message_channel', 'sms_template', 'sms_submit_enabled', 'sms_submit_template', 'sms_done_list',
      'alimtalk_submit_code',
    ]);
    const numericKeys = new Set(['est_wall_mm', 'est_infill_pct', 'est_price_per_m']);
    for (const [k, v] of Object.entries(body)) {
      if (numericKeys.has(k)) {
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0) return reply.code(400).send({ error: `잘못된 값: ${k}` });
      }
    }
    // System-wide messaging channel: customer notifications go out as SMS or
    // AlimTalk (one or the other, see message_channel in the admin settings UI).
    if (body.message_channel !== undefined && !['sms', 'alimtalk'].includes(body.message_channel)) {
      return reply.code(400).send({ error: '잘못된 발송 방식입니다.' });
    }
    if (body.sms_done_list !== undefined) {
      try {
        const arr = JSON.parse(body.sms_done_list);
        if (!Array.isArray(arr) || arr.length > 20) throw new Error('bad');
        for (const it of arr) {
          if (!it || typeof it !== 'object') throw new Error('bad');
          if (String(it.title ?? '').length > 100 || String(it.content ?? '').length > 2000) throw new Error('bad');
        }
      } catch {
        return reply.code(400).send({ error: '메시지 템플릿 형식이 올바르지 않습니다.' });
      }
    }
    const upsert = db.prepare(`
      INSERT INTO settings (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);
    const tx = db.transaction(() => {
      for (const [k, v] of Object.entries(body)) {
        if (!allowed.has(k)) continue;
        upsert.run(k, String(v));
      }
    });
    tx();
    return { ok: true };
  });
}

function insideDataDir(p) {
  const abs = path.resolve(p);
  const base = path.resolve(config.dataDir);
  return abs === base || abs.startsWith(base + path.sep);
}
