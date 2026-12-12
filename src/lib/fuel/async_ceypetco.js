'use strict';

const config = require('../../config');
const { fetchCeypetcoPrices, todayColomboStr } = require('./ceypetco_sync');

function ceypetcoOperations(repo) {
  const { get, run, tx } = repo;
  const audit = { record: repo.audit };
  async function readSetting(key) {
    try {
      const row = (await get('SELECT value FROM settings WHERE key = ?', key));
      return row ? row.value : null;
    } catch {
      return null;
    }
  }
  
  async function writeSetting(key, value) {
    try {
      (await run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, value == null ? '' : String(value)));
    } catch {
      // Ignore when settings table is not yet initialized
    }
  }
  
  async function getSyncStatus() {
    return {
      enabled: Boolean(config.ceypetcoSyncEnabled),
      intervalMinutes: Number(config.ceypetcoSyncIntervalMinutes) || 0,
      lastSyncAt: (await readSetting('ceypetco_last_sync_at')) || null,
      lastSyncStatus: (await readSetting('ceypetco_last_sync_status')) || null,
      lastSyncError: (await readSetting('ceypetco_last_sync_error')) || null,
      lastSyncSource: (await readSetting('ceypetco_last_sync_source')) || null,
      lastChangeAt: (await readSetting('ceypetco_last_change_at')) || null,
      inFlight: false,
    };
  }
  
  function isAutoSource(source) {
    return /^(CEYPETCO_AUTO|Auto-fetched|Historical price from ceypetco)/i.test(String(source || '').trim());
  }
  
  async function executeSync({ actorId = null, trigger = 'auto', fetchImpl, timeoutMs } = {}) {
    const nowIso = new Date().toISOString();
    try {
      const fetched = await fetchCeypetcoPrices({ fetchImpl, timeoutMs });
      const stored = [];
      const updated = [];
      const unchanged = [];
      const skippedManual = [];
      const fallbackToday = todayColomboStr();
  
      (await tx(async () => {
        for (const item of fetched.items) {
          const effDate = item.effectiveDate || fallbackToday;
          const exact = (await get(`
            SELECT id, price_per_litre_cents, source
              FROM fuel_prices
             WHERE fuel_type = ? AND effective_date = ?
          `, item.code, effDate));
  
          const latest = (await get(`
            SELECT id, price_per_litre_cents, effective_date, source
              FROM fuel_prices
             WHERE UPPER(COALESCE(fuel_type, fuel_kind)) = ?
             ORDER BY effective_date DESC, id DESC LIMIT 1
          `, item.code));
  
          if (exact) {
            const prevCents = Number(exact.price_per_litre_cents);
            if (prevCents === Number(item.priceCents)) {
              unchanged.push({
                code: item.code,
                label: item.label,
                priceCents: item.priceCents,
                effectiveDate: effDate,
              });
            } else if (isAutoSource(exact.source)) {
              (await run(`
                UPDATE fuel_prices
                   SET fuel_kind = ?,
                       price_per_litre_cents = ?,
                       price_per_litre = ?,
                       source = 'CEYPETCO_AUTO',
                       notes = 'Auto-fetched from ceypetco.gov.lk'
                 WHERE id = ?
              `, item.code, item.priceCents, item.priceCents / 100, exact.id));
              updated.push({
                code: item.code,
                label: item.label,
                priceCents: item.priceCents,
                previousCents: prevCents,
                effectiveDate: effDate,
              });
            } else {
              skippedManual.push({
                code: item.code,
                label: item.label,
                priceCents: item.priceCents,
                existingCents: prevCents,
                source: exact.source,
                effectiveDate: effDate,
              });
            }
          } else if (
            latest &&
            String(latest.effective_date || '').slice(0, 10) > effDate &&
            Number(latest.price_per_litre_cents) === Number(item.priceCents)
          ) {
            // Newer row already holds this exact price; avoid redundant back-dated entries.
            unchanged.push({
              code: item.code,
              label: item.label,
              priceCents: item.priceCents,
              effectiveDate: String(latest.effective_date).slice(0, 10),
            });
          } else {
            (await run(`
              INSERT INTO fuel_prices (
                fuel_type, fuel_kind, price_per_litre_cents, price_per_litre,
                effective_date, notes, source, created_by, entered_by
              ) VALUES (?, ?, ?, ?, ?, 'Auto-fetched from ceypetco.gov.lk', 'CEYPETCO_AUTO', ?, ?)
            `,
            item.code,
            item.code,
            item.priceCents,
            item.priceCents / 100,
            effDate,
            actorId || null,
            actorId ? String(actorId) : 'CEYPETCO_AUTO'));
  
            stored.push({
              code: item.code,
              label: item.label,
              priceCents: item.priceCents,
              effectiveDate: effDate,
            });
          }
        }
  
        (await writeSetting('ceypetco_last_sync_at', nowIso));
        (await writeSetting('ceypetco_last_sync_status', 'ok'));
        (await writeSetting('ceypetco_last_sync_error', ''));
        (await writeSetting('ceypetco_last_sync_source', fetched.source));
        if (stored.length > 0 || updated.length > 0) {
          (await writeSetting('ceypetco_last_change_at', nowIso));
        }
      }));
  
      const changed = stored.length > 0 || updated.length > 0;
      if (changed) {
        const summaryParts = [
          ...stored.map((s) => `${s.label} Rs ${(s.priceCents / 100).toFixed(2)} (${s.effectiveDate})`),
          ...updated.map((u) => `${u.label} Rs ${(u.priceCents / 100).toFixed(2)} (updated ${u.effectiveDate})`),
        ];
        try {
          (await audit.record({
            userId: actorId || null,
            entity: 'fuel_price',
            entityId: null,
            action: 'fuel.price.synced',
            after: { trigger, source: fetched.source, stored, updated },
            reason: `Ceypetco price sync (${fetched.source}): ${summaryParts.join(', ')}`,
          }));
        } catch (_) {}
      }
  
      return {
        source: fetched.source,
        fetchedCount: fetched.items.length,
        stored,
        updated,
        unchanged,
        skippedManual,
        changed,
      };
    } catch (err) {
      const errMsg = String(err && err.message ? err.message : err).slice(0, 300);
      (await writeSetting('ceypetco_last_sync_at', nowIso));
      (await writeSetting('ceypetco_last_sync_status', 'error'));
      (await writeSetting('ceypetco_last_sync_error', errMsg));
      throw err;
    }
  }
  return { getSyncStatus, syncCeypetcoPrices: executeSync };
}

module.exports = { ceypetcoOperations };
