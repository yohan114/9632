'use strict';

/**
 * Job Card Section-Wise Photo Inspection UI (Before Work & After Work)
 * ---------------------------------------------------------------------------
 * Mobile-first workshop capture UI designed for local HTTP LAN phones (:1949):
 *   - Uses native `<input type="file" accept="image/*" capture="environment" />`
 *     (never navigator.mediaDevices.getUserMedia) so Android & iOS launch the
 *     rear camera directly over HTTP.
 *   - Secondary gallery / multi-file picker (`accept="image/*" multiple`).
 *   - Client-side canvas compression & resizing (max 1400px, JPEG 0.78).
 *   - Real-time upload progress bar via XMLHttpRequest + FormData.
 *   - Strictly relative URLs (`/api/jobs/...`, `/uploads/inspections/...`).
 *   - Strictly CSP-compliant (zero inline event handlers or inline scripts).
 */

(function () {
  const DEFAULT_SECTIONS = [
    { key: 'EXTERIOR', label: 'Exterior', icon: '🚜', hint: 'Body, panels, tires/tracks, glass, lights' },
    { key: 'INTERIOR', label: 'Interior / Cabin', icon: '🎛️', hint: 'Dashboard, controls, odometer / hour-meter reading' },
    { key: 'ENGINE_MECHANICAL', label: 'Engine & Mechanical', icon: '⚙️', hint: 'Engine bay, belts, hoses, drivetrain, leaks' },
    { key: 'HYDRAULIC', label: 'Hydraulic System', icon: '🔧', hint: 'Cylinders, hydraulic hoses, pumps, valves, seals' },
    { key: 'OIL_LEVELS', label: 'Oil & Fluid Levels', icon: '🛢️', hint: 'Engine oil, hydraulic oil, coolant, transmission/brake fluid' },
    { key: 'OTHER', label: 'Other / Additional', icon: '📋', hint: 'Miscellaneous damage, parts, or notes' },
  ];

  const MAX_DIMENSION = 1400;
  const JPEG_QUALITY = 0.78;
  const MAX_RAW_MB = 25;

  // Keep active tab & open sections stable across re-renders per job card
  const uiStateByJob = new Map();

  function escHtml(v) {
    if (typeof esc === 'function') return esc(v);
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function notify(msg, kind) {
    if (typeof toast === 'function') toast(msg, kind);
    else console[kind === 'err' ? 'error' : 'log'](msg);
  }

  function fmtDateTime(raw) {
    if (!raw) return '';
    if (typeof slDateTime === 'function') return slDateTime(raw);
    return String(raw).slice(0, 16).replace('T', ' ');
  }

  function fmtBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  function getJobUiState(jobId, data) {
    const key = String(jobId);
    let st = uiStateByJob.get(key);
    if (!st) {
      const bf = data && data.stages && data.stages.BEFORE_WORK;
      const af = data && data.stages && data.stages.AFTER_WORK;
      let defaultTab = 'BEFORE_WORK';
      if (af && af.can_edit && bf && bf.photo_count > 0) defaultTab = 'AFTER_WORK';
      else if (af && af.unlocked && !af.can_edit && bf && bf.photo_count > 0 && af.photo_count > 0) defaultTab = 'COMPARE';
      st = {
        tab: defaultTab,
        openSections: new Set(['EXTERIOR']),
        compareOnlyPopulated: false,
      };
      uiStateByJob.set(key, st);
    }
    return st;
  }

  /**
   * Client-side compression & resizing (max 1400px, JPEG 78%).
   * Returns `{ blob, filename, mimeType, originalSize, compressedSize, width, height }`.
   */
  async function compressInspectionImage(file, maxDim = MAX_DIMENSION, quality = JPEG_QUALITY) {
    if (!file) throw new Error('No file selected');
    if (file.size > MAX_RAW_MB * 1024 * 1024) {
      throw new Error(`Photo "${file.name}" is larger than ${MAX_RAW_MB} MB.`);
    }
    if (file.type && !file.type.startsWith('image/')) {
      throw new Error('Only image files (JPEG, PNG, WebP) are supported.');
    }

    let sourceWidth = 0;
    let sourceHeight = 0;
    let drawSource = null;
    let cleanup = () => {};

    if (typeof createImageBitmap === 'function') {
      try {
        const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
        sourceWidth = bitmap.width;
        sourceHeight = bitmap.height;
        drawSource = bitmap;
        cleanup = () => { try { bitmap.close(); } catch (_) {} };
      } catch (_) {
        // Fall back to Image + ObjectURL below
      }
    }

    if (!drawSource) {
      const objectUrl = URL.createObjectURL(file);
      try {
        const img = await new Promise((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = () => reject(new Error('Could not decode image file'));
          el.src = objectUrl;
        });
        sourceWidth = img.naturalWidth || img.width;
        sourceHeight = img.naturalHeight || img.height;
        drawSource = img;
        cleanup = () => { try { URL.revokeObjectURL(objectUrl); } catch (_) {} };
      } catch (err) {
        URL.revokeObjectURL(objectUrl);
        throw err;
      }
    }

    try {
      let width = sourceWidth;
      let height = sourceHeight;
      if (width > maxDim || height > maxDim) {
        if (width >= height) {
          height = Math.max(1, Math.round((height * maxDim) / width));
          width = maxDim;
        } else {
          width = Math.max(1, Math.round((width * maxDim) / height));
          height = maxDim;
        }
      }

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(drawSource, 0, 0, width, height);

      const blob = await new Promise((resolve, reject) => {
        if (typeof canvas.toBlob === 'function') {
          canvas.toBlob(
            (b) => (b ? resolve(b) : reject(new Error('Image compression failed'))),
            'image/jpeg',
            quality
          );
        } else {
          try {
            const dataUrl = canvas.toDataURL('image/jpeg', quality);
            const parts = dataUrl.split(',');
            const bin = atob(parts[1]);
            const arr = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
            resolve(new Blob([arr], { type: 'image/jpeg' }));
          } catch (e) {
            reject(e);
          }
        }
      });

      const baseName = String(file.name || 'inspection')
        .replace(/\.[^.]+$/, '')
        .replace(/[^\w.-]+/g, '_')
        .slice(0, 80) || 'inspection';

      return {
        blob,
        filename: `${baseName}.jpg`,
        mimeType: 'image/jpeg',
        width,
        height,
        originalSize: file.size,
        compressedSize: blob.size,
      };
    } finally {
      cleanup();
    }
  }

  /**
   * Upload FormData with real-time progress callback using strictly relative API path.
   */
  function xhrPostFormData(urlPath, formData, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', urlPath, true);
      xhr.withCredentials = true;
      xhr.setRequestHeader('Accept', 'application/json');

      if (xhr.upload && typeof onProgress === 'function') {
        xhr.upload.addEventListener('progress', (evt) => {
          if (evt.lengthComputable && evt.total > 0) {
            onProgress(Math.min(100, Math.round((evt.loaded / evt.total) * 100)));
          }
        });
      }

      xhr.addEventListener('load', () => {
        let parsed = null;
        try {
          parsed = xhr.responseText ? JSON.parse(xhr.responseText) : null;
        } catch (_) {
          parsed = null;
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(parsed || { ok: true });
        } else {
          const msg = (parsed && parsed.error) || `Upload failed (HTTP ${xhr.status})`;
          reject(new Error(msg));
        }
      });

      xhr.addEventListener('error', () => reject(new Error('Network error while uploading photo')));
      xhr.addEventListener('abort', () => reject(new Error('Photo upload cancelled')));
      xhr.send(formData);
    });
  }

  function stageBadgeHtml(prefix, stageObj) {
    if (!stageObj) return '';
    if (stageObj.status === 'DONE') {
      return `<span class="badge green jc-insp-status-pill" title="${stageObj.sections_with_photos}/${stageObj.total_sections} sections documented">✓ ${escHtml(prefix)}: Done (${stageObj.photo_count})</span>`;
    }
    if (stageObj.status === 'PENDING') {
      return `<span class="badge amber jc-insp-status-pill">⏳ ${escHtml(prefix)}: Pending</span>`;
    }
    return `<span class="badge jc-insp-status-pill" title="${escHtml(stageObj.lock_reason || '')}">🔒 ${escHtml(prefix)}: Locked</span>`;
  }

  /**
   * Compact inspection status badges for the Job Card hero bar.
   */
  function renderJobInspectionHeroBadges(inspections) {
    if (!inspections || !inspections.stages) return '';
    return `<span class="jc-insp-hero-badges" id="jc-insp-hero-badges">${stageBadgeHtml('Before Inspection', inspections.stages.BEFORE_WORK)} ${stageBadgeHtml('After Inspection', inspections.stages.AFTER_WORK)}</span>`;
  }

  function openInspectionLightbox(allPhotos, startIdx, opts) {
    if (!Array.isArray(allPhotos) || !allPhotos.length) return;
    let curIdx = Math.max(0, Math.min(startIdx, allPhotos.length - 1));
    let zoom = 1;
    let rot = 0;

    const backdrop = document.createElement('div');
    backdrop.className = 'lightbox-backdrop jc-insp-lightbox';

    const closeModal = () => {
      window.removeEventListener('keydown', onKey);
      if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
    };

    const onKey = (e) => {
      if (e.key === 'Escape') closeModal();
      else if (e.key === 'ArrowLeft' && allPhotos.length > 1) {
        curIdx = (curIdx - 1 + allPhotos.length) % allPhotos.length;
        zoom = 1; rot = 0;
        draw();
      } else if (e.key === 'ArrowRight' && allPhotos.length > 1) {
        curIdx = (curIdx + 1) % allPhotos.length;
        zoom = 1; rot = 0;
        draw();
      }
    };
    window.addEventListener('keydown', onKey);

    function draw() {
      const p = allPhotos[curIdx];
      if (!p) { closeModal(); return; }
      const isBefore = p.stage === 'BEFORE_WORK';
      const canEditPhoto = Boolean(opts && opts.canEditStage && opts.canEditStage(p.stage));

      backdrop.innerHTML = `
        <div class="lightbox-modal jc-insp-lb-modal">
          <div class="lightbox-main">
            <div class="lightbox-header">
              <div class="lightbox-title">
                <span class="badge ${isBefore ? 'blue' : 'green'}" style="margin-right:6px">${isBefore ? 'BEFORE WORK' : 'AFTER WORK'}</span>
                ${escHtml(p.section_label || p.section)} (${curIdx + 1} / ${allPhotos.length})
              </div>
              <div class="lightbox-tools">
                <button type="button" class="lightbox-tool-btn" id="ji-lb-zi" title="Zoom in">🔍 +</button>
                <button type="button" class="lightbox-tool-btn" id="ji-lb-zo" title="Zoom out">🔍 −</button>
                <button type="button" class="lightbox-tool-btn" id="ji-lb-rot" title="Rotate 90°">⟳</button>
                <button type="button" class="lightbox-tool-btn" id="ji-lb-rst" title="Reset view">⟲</button>
                <button type="button" class="lightbox-tool-btn" id="ji-lb-close" title="Close" style="color:#f87171;font-weight:700">✕</button>
              </div>
            </div>
            <div class="lightbox-body">
              ${allPhotos.length > 1 ? '<button type="button" class="lightbox-nav-btn lightbox-prev" id="ji-lb-prev" aria-label="Previous photo">◀</button>' : ''}
              <div class="lightbox-img-wrap">
                <img id="ji-lb-img" class="lightbox-img" src="${escHtml(p.image_url)}" alt="${escHtml(p.caption || p.section_label || 'Inspection photo')}" style="transform:scale(${zoom}) rotate(${rot}deg)">
              </div>
              ${allPhotos.length > 1 ? '<button type="button" class="lightbox-nav-btn lightbox-next" id="ji-lb-next" aria-label="Next photo">▶</button>' : ''}
            </div>
          </div>
          <div class="lightbox-side">
            <h4 style="margin:0 0 10px;font-size:14px;color:#f8fafc;border-bottom:1px solid rgba(255,255,255,0.12);padding-bottom:8px">Inspection Photo Details</h4>
            <div style="font-size:12px;color:#cbd5e1;display:flex;flex-direction:column;gap:4px;margin-bottom:12px">
              <div><span style="color:#94a3b8">Stage:</span> <b>${isBefore ? 'Before Work' : 'After Work'}</b></div>
              <div><span style="color:#94a3b8">Section:</span> <b>${escHtml(p.section_label || p.section)}</b></div>
              <div><span style="color:#94a3b8">Uploaded by:</span> <b>${escHtml(p.uploaded_by_name || 'Workshop User')}</b></div>
              <div><span style="color:#94a3b8">Timestamp:</span> ${escHtml(fmtDateTime(p.created_at))}</div>
              <div><span style="color:#94a3b8">Size:</span> ${escHtml(fmtBytes(p.file_size))}</div>
            </div>
            <label style="color:#94a3b8;font-size:11px;display:block;margin-bottom:4px">Caption / Photo Note</label>
            <textarea id="ji-lb-caption" rows="3" placeholder="Optional photo note..." ${canEditPhoto ? '' : 'readonly'} style="background:#1e293b;border-color:#334155;color:#fff;margin-bottom:10px;width:100%">${escHtml(p.caption || '')}</textarea>
            <div style="display:flex;flex-direction:column;gap:8px">
              ${canEditPhoto ? '<button type="button" class="primary" id="ji-lb-save" style="width:100%">💾 Save Caption</button>' : ''}
              <a class="btn" href="${escHtml(p.image_url)}" download="${escHtml(p.file_name || 'inspection.jpg')}" style="width:100%;text-align:center">⬇ Download Photo</a>
              ${canEditPhoto ? '<button type="button" class="btn danger" id="ji-lb-del" style="width:100%;margin-top:4px">🗑️ Delete Photo</button>' : ''}
            </div>
          </div>
        </div>
      `;

      const imgEl = qs('#ji-lb-img', backdrop);
      if (imgEl) {
        imgEl.addEventListener('error', () => {
          const box = document.createElement('div');
          box.style.cssText = 'padding:24px 32px;border:1px dashed #475569;border-radius:8px;color:#cbd5e1;font-size:13px;text-align:center';
          box.textContent = '🖼️ Inspection image file unavailable on storage';
          imgEl.replaceWith(box);
        }, { once: true });
      }
      const updateTransform = () => {
        if (imgEl) imgEl.style.transform = `scale(${zoom}) rotate(${rot}deg)`;
      };

      qs('#ji-lb-zi', backdrop).addEventListener('click', () => { zoom = Math.min(3.5, zoom + 0.3); updateTransform(); });
      qs('#ji-lb-zo', backdrop).addEventListener('click', () => { zoom = Math.max(0.5, zoom - 0.3); updateTransform(); });
      qs('#ji-lb-rot', backdrop).addEventListener('click', () => { rot = (rot + 90) % 360; updateTransform(); });
      qs('#ji-lb-rst', backdrop).addEventListener('click', () => { zoom = 1; rot = 0; updateTransform(); });
      qs('#ji-lb-close', backdrop).addEventListener('click', closeModal);
      backdrop.onclick = (e) => { if (e.target === backdrop) closeModal(); };

      const prevBtn = qs('#ji-lb-prev', backdrop);
      if (prevBtn) {
        prevBtn.addEventListener('click', () => {
          curIdx = (curIdx - 1 + allPhotos.length) % allPhotos.length;
          zoom = 1; rot = 0;
          draw();
        });
      }
      const nextBtn = qs('#ji-lb-next', backdrop);
      if (nextBtn) {
        nextBtn.addEventListener('click', () => {
          curIdx = (curIdx + 1) % allPhotos.length;
          zoom = 1; rot = 0;
          draw();
        });
      }

      const saveBtn = qs('#ji-lb-save', backdrop);
      if (saveBtn) {
        saveBtn.addEventListener('click', async () => {
          const cap = qs('#ji-lb-caption', backdrop).value.trim();
          saveBtn.disabled = true;
          try {
            const res = await api(`/jobs/${opts.jobId}/inspections/photos/${p.id}`, {
              method: 'PATCH',
              body: { caption: cap },
            });
            p.caption = (res && res.photo && res.photo.caption) || cap;
            notify('Caption saved');
            if (typeof opts.onChanged === 'function') opts.onChanged();
          } catch (err) {
            notify(err.message || 'Failed to save caption', 'err');
          } finally {
            saveBtn.disabled = false;
          }
        });
      }

      const delBtn = qs('#ji-lb-del', backdrop);
      if (delBtn) {
        delBtn.addEventListener('click', async () => {
          if (!confirm('Delete this inspection photo?')) return;
          delBtn.disabled = true;
          try {
            const res = await api(`/jobs/${opts.jobId}/inspections/photos/${p.id}`, { method: 'DELETE' });
            allPhotos.splice(curIdx, 1);
            notify('Inspection photo deleted');
            if (typeof opts.onChanged === 'function') opts.onChanged(res && res.inspections);
            if (allPhotos.length) {
              curIdx = Math.min(curIdx, allPhotos.length - 1);
              draw();
            } else {
              closeModal();
            }
          } catch (err) {
            notify(err.message || 'Delete failed', 'err');
            delBtn.disabled = false;
          }
        });
      }
    }

    draw();
    document.body.appendChild(backdrop);
  }

  function renderPhotoThumbCard(p, canEdit, sectionLabel) {
    return `
      <div class="jc-insp-thumb" data-photo-id="${p.id}">
        <button type="button" class="jc-insp-thumb-open" data-open-photo="${p.id}" aria-label="View ${escHtml(sectionLabel)} photo full screen">
          <img src="${escHtml(p.image_url)}" alt="${escHtml(p.caption || sectionLabel)}" loading="lazy">
        </button>
        <div class="jc-insp-thumb-body">
          ${p.caption ? `<div class="jc-insp-thumb-cap" title="${escHtml(p.caption)}">${escHtml(p.caption)}</div>` : ''}
          <div class="jc-insp-thumb-meta">
            <span>👤 ${escHtml(p.uploaded_by_name || 'Workshop')}</span>
            <span>🕒 ${escHtml(fmtDateTime(p.created_at))}</span>
          </div>
          ${canEdit ? `
            <div class="jc-insp-thumb-actions">
              <label class="btn sm jc-insp-retake-btn" title="Retake photo using rear camera">
                🔄 Retake
                <input type="file" accept="image/*" capture="environment" class="jc-insp-hidden-input" data-retake-photo="${p.id}">
              </label>
              <button type="button" class="btn sm danger jc-insp-del-btn" data-del-photo="${p.id}" title="Delete photo">🗑️</button>
            </div>
          ` : ''}
        </div>
      </div>
    `;
  }

  function renderStageSectionsHtml(stageObj, sectionsDef, uiState) {
    if (!stageObj.unlocked) {
      return `
        <div class="jc-insp-lock-banner">
          <div style="font-size:20px">🔒</div>
          <div>
            <div style="font-weight:700;margin-bottom:2px">${escHtml(stageObj.label)} Locked</div>
            <div class="muted" style="font-size:12.5px">${escHtml(stageObj.lock_reason || 'Not yet available at this workflow stage.')}</div>
          </div>
        </div>
      `;
    }

    const readOnlyNotice = !stageObj.can_edit && stageObj.lock_reason
      ? `<div class="jc-insp-ro-banner">ℹ️ ${escHtml(stageObj.lock_reason)}</div>`
      : '';

    const cards = sectionsDef.map((secDef) => {
      const sec = stageObj.sections[secDef.key] || {
        section: secDef.key, label: secDef.label, icon: secDef.icon, hint: secDef.hint, notes: '', photo_count: 0, photos: [],
      };
      const isOpen = uiState.openSections.has(secDef.key) || sec.photo_count > 0;
      const secIdSafe = `${stageObj.stage}_${secDef.key}`;

      return `
        <details class="jc-insp-sec" data-insp-sec="${secDef.key}" ${isOpen ? 'open' : ''}>
          <summary class="jc-insp-sec-sum">
            <div class="jc-insp-sec-title">
              <span class="jc-insp-sec-icon">${escHtml(secDef.icon || '📷')}</span>
              <div>
                <div class="jc-insp-sec-name">${escHtml(secDef.label)}</div>
                <div class="jc-insp-sec-hint">${escHtml(secDef.hint)}</div>
              </div>
            </div>
            <div class="jc-insp-sec-right">
              ${sec.notes ? '<span class="badge blue" style="font-size:10.5px">📝 Note</span>' : ''}
              <span class="badge ${sec.photo_count > 0 ? 'green' : ''}">${sec.photo_count} photo${sec.photo_count === 1 ? '' : 's'}</span>
              <span class="jc-insp-chev">▾</span>
            </div>
          </summary>

          <div class="jc-insp-sec-body">
            ${stageObj.can_edit ? `
              <div class="jc-insp-capture-bar">
                <label class="btn primary jc-insp-cam-btn" for="jc-cam-${secIdSafe}">
                  📷 Take Photo
                </label>
                <input type="file" id="jc-cam-${secIdSafe}" accept="image/*" capture="environment" class="jc-insp-hidden-input" data-upload-stage="${stageObj.stage}" data-upload-section="${secDef.key}" data-upload-mode="camera">

                <label class="btn jc-insp-gal-btn" for="jc-gal-${secIdSafe}">
                  🖼️ Upload from Gallery
                </label>
                <input type="file" id="jc-gal-${secIdSafe}" accept="image/*" multiple class="jc-insp-hidden-input" data-upload-stage="${stageObj.stage}" data-upload-section="${secDef.key}" data-upload-mode="gallery">
              </div>

              <div class="jc-insp-progress-wrap" id="jc-prog-${secIdSafe}" style="display:none">
                <div class="jc-insp-progress-text" id="jc-prog-txt-${secIdSafe}">Compressing...</div>
                <div class="jc-insp-progress-track">
                  <div class="jc-insp-progress-bar" id="jc-prog-bar-${secIdSafe}" style="width:0%"></div>
                </div>
              </div>
            ` : ''}

            ${sec.photos.length
              ? `<div class="jc-insp-grid">${sec.photos.map((p) => renderPhotoThumbCard(p, stageObj.can_edit, secDef.label)).join('')}</div>`
              : `<div class="jc-insp-empty muted">No ${escHtml(stageObj.short_label.toLowerCase())} photos captured for ${escHtml(secDef.label)} yet.</div>`}

            <div class="jc-insp-note-box">
              <label class="jc-insp-note-lbl" for="jc-note-${secIdSafe}">Remarks / Condition Note (${escHtml(secDef.label)})</label>
              <div class="jc-insp-note-row">
                <input type="text" id="jc-note-${secIdSafe}" class="input jc-insp-note-input" data-note-stage="${stageObj.stage}" data-note-section="${secDef.key}" value="${escHtml(sec.notes || '')}" placeholder="e.g. Scratch on left door, oil level low, meter 14,520 hr..." ${stageObj.can_edit ? '' : 'readonly'}>
                ${stageObj.can_edit ? `<button type="button" class="btn sm jc-insp-note-save" data-save-note-stage="${stageObj.stage}" data-save-note-section="${secDef.key}">💾 Save Note</button>` : ''}
              </div>
              ${sec.notes_updated_at ? `<div class="muted" style="font-size:11px;margin-top:3px">Last updated ${escHtml(fmtDateTime(sec.notes_updated_at))}${sec.notes_updated_by_name ? ` by ${escHtml(sec.notes_updated_by_name)}` : ''}</div>` : ''}
            </div>
          </div>
        </details>
      `;
    }).join('');

    return `${readOnlyNotice}<div class="jc-insp-sec-list">${cards}</div>`;
  }

  function renderCompareViewHtml(data, sectionsDef, uiState) {
    const bf = data.stages.BEFORE_WORK;
    const af = data.stages.AFTER_WORK;
    const filtered = uiState.compareOnlyPopulated
      ? sectionsDef.filter((s) => {
          const b = bf.sections[s.key];
          const a = af.sections[s.key];
          return (b && (b.photo_count > 0 || b.notes)) || (a && (a.photo_count > 0 || a.notes));
        })
      : sectionsDef;

    const renderCol = (stageLabel, badgeCls, secData, stageUnlocked, lockReason) => `
      <div class="jc-insp-cmp-col">
        <div class="jc-insp-cmp-col-head">
          <span class="badge ${badgeCls}">${escHtml(stageLabel)}</span>
          <span class="muted" style="font-size:11.5px">${secData.photo_count} photo${secData.photo_count === 1 ? '' : 's'}</span>
        </div>
        ${!stageUnlocked
          ? `<div class="muted" style="font-size:12px;padding:10px 0">🔒 ${escHtml(lockReason || 'Not yet unlocked')}</div>`
          : `
            ${secData.notes ? `<div class="jc-insp-cmp-note"><b>Remarks:</b> ${escHtml(secData.notes)}</div>` : ''}
            ${secData.photos.length
              ? `<div class="jc-insp-grid jc-insp-grid-cmp">${secData.photos.map((p) => renderPhotoThumbCard(p, false, secData.label)).join('')}</div>`
              : '<div class="jc-insp-empty muted">No photos captured</div>'}
          `}
      </div>
    `;

    return `
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:10px">
        <div class="muted" style="font-size:12px">Side-by-side comparison of vehicle condition before and after workshop repairs.</div>
        <label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;cursor:pointer;margin:0;text-transform:none;letter-spacing:0">
          <input type="checkbox" id="jc-insp-cmp-only" ${uiState.compareOnlyPopulated ? 'checked' : ''} style="width:auto;min-height:0;margin:0">
          Show sections with photos/notes only
        </label>
      </div>
      ${filtered.length
        ? filtered.map((secDef) => `
          <div class="jc-insp-cmp-sec">
            <div class="jc-insp-cmp-sec-head">
              <b>${escHtml(secDef.icon || '📷')} ${escHtml(secDef.label)}</b>
              <span class="muted" style="font-size:11.5px">${escHtml(secDef.hint)}</span>
            </div>
            <div class="jc-insp-cmp-grid">
              ${renderCol('Before Work', 'blue', bf.sections[secDef.key], bf.unlocked, bf.lock_reason)}
              ${renderCol('After Work', 'green', af.sections[secDef.key], af.unlocked, af.lock_reason)}
            </div>
          </div>
        `).join('')
        : '<div class="jc-insp-empty muted">No inspection photos or remarks have been recorded yet.</div>'}
    `;
  }

  function renderJobInspectionsSectionHtml(job, inspections) {
    if (!job || !inspections) return '';
    return `<div class="card section jc-insp-card" id="jc-inspections-panel"></div>`;
  }

  function wireJobInspectionsSection(container, job, initialInspections, onRefresh) {
    const panel = qs('#jc-inspections-panel', container);
    if (!panel || !job || !initialInspections) return;

    let data = initialInspections;
    const uiState = getJobUiState(job.id, data);

    const syncHeroBadges = () => {
      const heroWrap = qs('#jc-insp-hero-badges', container);
      if (heroWrap && data && data.stages) {
        heroWrap.innerHTML = `${stageBadgeHtml('Before Inspection', data.stages.BEFORE_WORK)} ${stageBadgeHtml('After Inspection', data.stages.AFTER_WORK)}`;
      }
    };

    const collectAllPhotos = () => {
      const out = [];
      const defs = (data && data.section_definitions) || DEFAULT_SECTIONS;
      const labelByKey = new Map(defs.map((s) => [s.key, s.label]));
      for (const stageKey of ['BEFORE_WORK', 'AFTER_WORK']) {
        const st = data && data.stages && data.stages[stageKey];
        if (!st || !st.sections) continue;
        for (const secDef of defs) {
          const sec = st.sections[secDef.key];
          if (!sec || !Array.isArray(sec.photos)) continue;
          for (const p of sec.photos) {
            out.push({ ...p, section_label: labelByKey.get(p.section) || p.section });
          }
        }
      }
      return out;
    };

    async function handleFilesUpload(stage, section, files) {
      const fileList = Array.from(files || []).filter(Boolean);
      if (!fileList.length) return;
      const secIdSafe = `${stage}_${section}`;
      const progWrap = qs(`#jc-prog-${secIdSafe}`, panel);
      const progTxt = qs(`#jc-prog-txt-${secIdSafe}`, panel);
      const progBar = qs(`#jc-prog-bar-${secIdSafe}`, panel);

      if (progWrap) progWrap.style.display = 'block';
      if (progBar) progBar.style.width = '5%';

      try {
        const formData = new FormData();
        let totalOrig = 0;
        let totalComp = 0;

        for (let i = 0; i < fileList.length; i++) {
          if (progTxt) {
            progTxt.textContent = `Compressing photo ${i + 1} of ${fileList.length}...`;
          }
          const comp = await compressInspectionImage(fileList[i]);
          totalOrig += comp.originalSize;
          totalComp += comp.compressedSize;
          formData.append('photos', comp.blob, comp.filename);
          if (progBar) progBar.style.width = `${Math.min(35, Math.round(((i + 1) / fileList.length) * 35))}%`;
        }

        if (progTxt) {
          const ratio = totalOrig > 0 ? ` (${fmtBytes(totalOrig)} → ${fmtBytes(totalComp)})` : '';
          progTxt.textContent = `Uploading ${fileList.length} photo${fileList.length === 1 ? '' : 's'}${ratio}... 0%`;
        }

        const res = await xhrPostFormData(
          `/api/jobs/${encodeURIComponent(job.id)}/inspections/${encodeURIComponent(stage)}/${encodeURIComponent(section)}/photos`,
          formData,
          (pct) => {
            if (progBar) progBar.style.width = `${35 + Math.round(pct * 0.65)}%`;
            if (progTxt) progTxt.textContent = `Uploading ${fileList.length} photo${fileList.length === 1 ? '' : 's'}... ${pct}%`;
          }
        );

        if (res && res.inspections) data = res.inspections;
        else data = await api(`/jobs/${job.id}/inspections`);
        uiState.openSections.add(section);
        notify(`Uploaded ${fileList.length} inspection photo${fileList.length === 1 ? '' : 's'}`);
        draw();
      } catch (err) {
        notify(err.message || 'Photo upload failed', 'err');
        if (progWrap) progWrap.style.display = 'none';
      }
    }

    async function handleRetakePhoto(photoId, file) {
      if (!file) return;
      try {
        notify('Compressing & uploading replacement photo...', 'ok');
        const comp = await compressInspectionImage(file);
        const formData = new FormData();
        formData.append('photo', comp.blob, comp.filename);
        const res = await xhrPostFormData(
          `/api/jobs/${encodeURIComponent(job.id)}/inspections/photos/${encodeURIComponent(photoId)}/retake`,
          formData
        );
        if (res && res.inspections) data = res.inspections;
        else data = await api(`/jobs/${job.id}/inspections`);
        notify('Photo replaced');
        draw();
      } catch (err) {
        notify(err.message || 'Retake failed', 'err');
      }
    }

    function draw() {
      const sectionsDef = (data && data.section_definitions) || DEFAULT_SECTIONS;
      const bf = data.stages.BEFORE_WORK;
      const af = data.stages.AFTER_WORK;
      syncHeroBadges();

      let tabBody = '';
      if (uiState.tab === 'BEFORE_WORK') {
        tabBody = renderStageSectionsHtml(bf, sectionsDef, uiState);
      } else if (uiState.tab === 'AFTER_WORK') {
        tabBody = renderStageSectionsHtml(af, sectionsDef, uiState);
      } else {
        tabBody = renderCompareViewHtml(data, sectionsDef, uiState);
      }

      panel.innerHTML = `
        <div class="jc-insp-head">
          <div>
            <h3 style="margin:0;display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              <span>📸 Vehicle Photo Inspection</span>
              <span class="muted" style="font-size:12px;font-weight:400">(Before &amp; After Work)</span>
            </h3>
            <div class="jc-insp-head-badges">
              ${stageBadgeHtml('Before Inspection', bf)}
              ${stageBadgeHtml('After Inspection', af)}
            </div>
          </div>
          <div class="jc-insp-tabs" role="tablist">
            <button type="button" class="btn sm ${uiState.tab === 'BEFORE_WORK' ? 'primary' : ''}" data-insp-tab="BEFORE_WORK">
              📷 Before Work <span class="badge">${bf.photo_count}</span>
            </button>
            <button type="button" class="btn sm ${uiState.tab === 'AFTER_WORK' ? 'primary' : ''}" data-insp-tab="AFTER_WORK">
              ✅ After Work <span class="badge">${af.photo_count}</span>
            </button>
            <button type="button" class="btn sm ${uiState.tab === 'COMPARE' ? 'primary' : ''}" data-insp-tab="COMPARE">
              ⚖️ Before vs. After
            </button>
          </div>
        </div>
        <div class="jc-insp-body">${tabBody}</div>
      `;

      // Wire tabs
      qsa('[data-insp-tab]', panel).forEach((btn) => {
        btn.addEventListener('click', () => {
          uiState.tab = btn.dataset.inspTab;
          draw();
        });
      });

      // Track open/closed state on collapsible sections
      qsa('details.jc-insp-sec', panel).forEach((det) => {
        det.addEventListener('toggle', () => {
          const secKey = det.dataset.inspSec;
          if (!secKey) return;
          if (det.open) uiState.openSections.add(secKey);
          else uiState.openSections.delete(secKey);
        });
      });

      // Wire camera & gallery file inputs
      qsa('input[data-upload-stage]', panel).forEach((inp) => {
        inp.addEventListener('change', async () => {
          const stage = inp.dataset.uploadStage;
          const section = inp.dataset.uploadSection;
          const files = inp.files;
          if (files && files.length) {
            await handleFilesUpload(stage, section, files);
          }
          inp.value = '';
        });
      });

      // Wire section remarks Save buttons
      qsa('[data-save-note-stage]', panel).forEach((btn) => {
        btn.addEventListener('click', async () => {
          const stage = btn.dataset.saveNoteStage;
          const section = btn.dataset.saveNoteSection;
          const inp = qs(`input[data-note-stage="${stage}"][data-note-section="${section}"]`, panel);
          const notes = inp ? inp.value : '';
          btn.disabled = true;
          try {
            const res = await api(`/jobs/${job.id}/inspections/${stage}/${section}/notes`, {
              method: 'PUT',
              body: { notes },
            });
            if (res && res.inspections) data = res.inspections;
            uiState.openSections.add(section);
            notify('Section remarks saved');
            draw();
          } catch (err) {
            notify(err.message || 'Failed to save remarks', 'err');
            btn.disabled = false;
          }
        });
      });

      // Wire thumbnail lightbox open
      qsa('[data-open-photo]', panel).forEach((btn) => {
        btn.addEventListener('click', () => {
          const pid = Number(btn.dataset.openPhoto);
          const list = collectAllPhotos();
          const idx = list.findIndex((x) => Number(x.id) === pid);
          if (idx >= 0) {
            openInspectionLightbox(list, idx, {
              jobId: job.id,
              canEditStage: (stKey) => Boolean(data && data.stages && data.stages[stKey] && data.stages[stKey].can_edit),
              onChanged: async (nextInsp) => {
                if (nextInsp) data = nextInsp;
                else {
                  try { data = await api(`/jobs/${job.id}/inspections`); } catch (_) {}
                }
                draw();
              },
            });
          }
        });
      });

      // Wire retake camera inputs
      qsa('input[data-retake-photo]', panel).forEach((inp) => {
        inp.addEventListener('change', async () => {
          const pid = Number(inp.dataset.retakePhoto);
          const file = inp.files && inp.files[0];
          if (file) await handleRetakePhoto(pid, file);
          inp.value = '';
        });
      });

      // Wire delete buttons
      qsa('[data-del-photo]', panel).forEach((btn) => {
        btn.addEventListener('click', async () => {
          const pid = Number(btn.dataset.delPhoto);
          if (!confirm('Delete this inspection photo?')) return;
          btn.disabled = true;
          try {
            const res = await api(`/jobs/${job.id}/inspections/photos/${pid}`, { method: 'DELETE' });
            if (res && res.inspections) data = res.inspections;
            else data = await api(`/jobs/${job.id}/inspections`);
            notify('Photo deleted');
            draw();
          } catch (err) {
            notify(err.message || 'Delete failed', 'err');
            btn.disabled = false;
          }
        });
      });

      // Graceful fallback for any missing/broken thumbnail image
      qsa('.jc-insp-thumb-open img', panel).forEach((img) => {
        img.addEventListener('error', () => {
          const box = document.createElement('div');
          box.style.cssText = 'display:flex;align-items:center;justify-content:center;width:100%;height:120px;background:#f1f5f9;color:#64748b;font-size:12px;text-align:center;padding:8px';
          box.textContent = '🖼️ Image file unavailable';
          img.replaceWith(box);
        }, { once: true });
      });

      // Wire compare populated-only toggle
      const cmpChk = qs('#jc-insp-cmp-only', panel);
      if (cmpChk) {
        cmpChk.addEventListener('change', () => {
          uiState.compareOnlyPopulated = cmpChk.checked;
          draw();
        });
      }
    }

    draw();
  }

  if (typeof window !== 'undefined') {
    window.JOB_INSPECTION_SECTIONS = DEFAULT_SECTIONS;
    window.renderJobInspectionHeroBadges = renderJobInspectionHeroBadges;
    window.renderJobInspectionsSectionHtml = renderJobInspectionsSectionHtml;
    window.wireJobInspectionsSection = wireJobInspectionsSection;
    window.compressInspectionImage = compressInspectionImage;
  }
})();
