(() => {
  const STORAGE_KEY = 'vega_bridge_profiles_v1';
  const RESOLUTIONS = ['2160p', '1080p', '720p', '480p', '360p'];
  const LANG_OPTIONS = [
    { code: 'hi', label: 'Hindi' },
    { code: 'en', label: 'English' },
    { code: 'ta', label: 'Tamil' },
    { code: 'te', label: 'Telugu' },
    { code: 'ml', label: 'Malayalam' },
    { code: 'kn', label: 'Kannada' },
    { code: 'bn', label: 'Bengali' },
    { code: 'pa', label: 'Punjabi' },
    { code: 'ja', label: 'Japanese' },
    { code: 'ko', label: 'Korean' },
  ];

  const state = {
    providers: [],
    defaults: null,
    presets: {},
    repo: '',
    lastSyncAt: null,
    profiles: [],
    activeProfileId: '',
    filterCat: 'all',
    searchQuery: '',
    encodeTimer: null,
  };

  const $ = (id) => document.getElementById(id);

  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.remove('show'), 2200);
  }

  function makeId() {
    return 'p_' + Math.random().toString(36).slice(2, 9);
  }

  function getActiveProfile() {
    return state.profiles.find((p) => p.id === state.activeProfileId) || state.profiles[0];
  }

  function saveProfiles() {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ profiles: state.profiles, activeProfileId: state.activeProfileId })
      );
    } catch {
      // Ignore storage quota issues
    }
  }

  function loadProfiles(defaults) {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
      if (saved && Array.isArray(saved.profiles) && saved.profiles.length > 0) {
        state.profiles = saved.profiles;
        state.activeProfileId = saved.activeProfileId || saved.profiles[0].id;
      }
    } catch {
      // Ignore parse error
    }

    if (state.profiles.length === 0) {
      state.profiles = [{ id: 'p_main', ...structuredClone(defaults), name: 'Main' }];
      state.activeProfileId = 'p_main';
    }

    // If opened with ?cfg=..., import it as a temporary or matching profile
    const params = new URLSearchParams(window.location.search);
    const cfgParam = params.get('cfg');
    if (cfgParam) {
      try {
        const padded = cfgParam.replace(/-/g, '+').replace(/_/g, '/');
        const raw = JSON.parse(atob(padded));
        if (raw && typeof raw === 'object') {
          const imported = {
            id: 'p_imported',
            name: raw.n || 'Imported',
            providers: Array.isArray(raw.p) ? raw.p : defaults.providers,
            hiddenCatalogs: Array.isArray(raw.hc) ? raw.hc : [],
            enableCatalogs: raw.ec !== 0,
            qualities: Array.isArray(raw.q) ? raw.q : defaults.qualities,
            includeUnknownQuality: raw.uq !== 0,
            blockCam: raw.bc === 1,
            maxPerResolution: Number(raw.mr) || 0,
            minSizeMb: Number(raw.ms) || 0,
            maxSizeGb: Number(raw.xs) || 0,
            groupBy: raw.gb || 'default',
            sortBy: raw.sb || 'quality',
            preferredLangs: Array.isArray(raw.pl) ? raw.pl : [],
            formatterPreset: raw.fp || 'modern',
            useProxy: raw.px === 1,
          };
          const idx = state.profiles.findIndex((p) => p.id === 'p_imported');
          if (idx >= 0) state.profiles[idx] = imported;
          else state.profiles.push(imported);
          state.activeProfileId = 'p_imported';
        }
      } catch {
        // Ignore invalid cfg query param
      }
    }
    saveProfiles();
  }

  function scheduleEncode() {
    saveProfiles();
    updateStats();
    updateFormatterPreview();
    clearTimeout(state.encodeTimer);
    state.encodeTimer = setTimeout(async () => {
      const profile = getActiveProfile();
      try {
        const res = await fetch('/api/encode', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(profile),
        });
        const data = await res.json();
        if (data.manifestUrl) {
          $('addonUrlInput').value = data.manifestUrl;
          $('installStremioBtn').href = data.stremioUrl;
        }
      } catch {
        // Fallback client-side display
        $('addonUrlInput').value = `${window.location.origin}/manifest.json`;
        $('installStremioBtn').href = `stremio://${window.location.host}/manifest.json`;
      }
    }, 150);
  }

  function renderProfiles() {
    const container = $('profilesList');
    container.innerHTML = '';
    for (const p of state.profiles) {
      const el = document.createElement('button');
      el.className = 'profile-pill' + (p.id === state.activeProfileId ? ' active' : '');
      const initial = (p.name || 'P').charAt(0).toUpperCase();
      el.innerHTML = `<span class="profile-avatar">${initial}</span><span>${escapeHtml(p.name)}</span>`;
      if (state.profiles.length > 1) {
        const del = document.createElement('span');
        del.className = 'profile-del';
        del.textContent = '×';
        del.title = 'Delete profile';
        del.addEventListener('click', (e) => {
          e.stopPropagation();
          state.profiles = state.profiles.filter((x) => x.id !== p.id);
          if (state.activeProfileId === p.id) state.activeProfileId = state.profiles[0].id;
          renderAll();
          showToast(`Deleted "${p.name}"`);
        });
        el.appendChild(del);
      }
      el.addEventListener('click', () => {
        state.activeProfileId = p.id;
        renderAll();
      });
      container.appendChild(el);
    }
  }

  function updateStats() {
    const profile = getActiveProfile();
    const enabledCount = state.providers.filter((p) => !p.disabled).length;
    $('statSources').textContent = String(profile.providers.length);
    $('statSourcesSub').textContent = `of ${state.providers.length} (${enabledCount} ready)`;

    const qs = profile.qualities.length > 0 ? profile.qualities : RESOLUTIONS;
    const labels = qs.map((q) => (q === '2160p' ? '4K' : q));
    $('statQualities').textContent =
      labels.length === 1 ? labels[0] : `${labels[0]} → ${labels[labels.length - 1]}`;
    $('statCamSub').textContent = profile.blockCam ? 'CAM blocked' : 'All links';

    const visibleCats = profile.providers.filter((id) => !profile.hiddenCatalogs.includes(id)).length;
    $('statCatalogs').textContent = profile.enableCatalogs ? 'ON' : 'OFF';
    $('statCatalogsSub').textContent = profile.enableCatalogs
      ? `${Math.min(visibleCats, 18)} home rows`
      : 'Streams only';

    const preset = state.presets[profile.formatterPreset];
    $('statFormat').textContent = preset ? preset.label.replace('Vega ', '') : 'Modern';
  }

  function renderProviders() {
    const profile = getActiveProfile();
    const activeSet = new Set(profile.providers);
    const q = state.searchQuery.trim().toLowerCase();

    const filtered = state.providers.filter((p) => {
      if (state.filterCat === 'active' && !activeSet.has(p.value)) return false;
      if (
        ['global', 'india', 'anime', 'english'].includes(state.filterCat) &&
        String(p.type || '').toLowerCase() !== state.filterCat
      ) {
        return false;
      }
      if (
        q &&
        !`${p.displayName} ${p.value} ${p.type}`.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });

    const grid = $('providersGrid');
    grid.innerHTML = '';
    if (filtered.length === 0) {
      grid.innerHTML = '<div class="empty-state">No providers match your filter.</div>';
      return;
    }

    for (const p of filtered) {
      const enabled = activeSet.has(p.value);
      const card = document.createElement('div');
      card.className =
        'provider-card' +
        (enabled ? ' enabled' : '') +
        (p.disabled ? ' disabled-upstream' : '');

      const healthStatus = (p.health && p.health.status) || 'unknown';
      const iconHtml = p.icon
        ? `<img src="${escapeHtml(p.icon)}" alt="" loading="lazy" onerror="this.parentElement.textContent='${escapeHtml(p.displayName.charAt(0).toUpperCase())}'" />`
        : escapeHtml(p.displayName.charAt(0).toUpperCase());

      card.innerHTML = `
        <div class="p-icon">${iconHtml}</div>
        <div class="p-body">
          <div class="p-name">${escapeHtml(p.displayName)}</div>
          <div class="p-meta">
            <span class="dot ${healthStatus}"></span>
            <span>${escapeHtml(p.type)}</span>
            <span>v${escapeHtml(p.version)}</span>
            ${p.disabled ? '<span>· off</span>' : ''}
          </div>
        </div>
        <div class="p-check">${enabled ? '✓' : ''}</div>
      `;

      card.addEventListener('click', () => {
        if (activeSet.has(p.value)) {
          profile.providers = profile.providers.filter((x) => x !== p.value);
        } else {
          profile.providers.push(p.value);
        }
        renderProviders();
        renderCatalogs();
        scheduleEncode();
      });
      grid.appendChild(card);
    }
  }

  function renderFilters() {
    const profile = getActiveProfile();

    const qWrap = $('qualityChips');
    qWrap.innerHTML = '';
    for (const res of RESOLUTIONS) {
      const active = profile.qualities.includes(res);
      const btn = document.createElement('button');
      btn.className = 'chip' + (active ? ' active' : '');
      btn.textContent = res === '2160p' ? '4K / 2160p' : res;
      btn.addEventListener('click', () => {
        if (profile.qualities.includes(res)) {
          if (profile.qualities.length > 1) {
            profile.qualities = profile.qualities.filter((x) => x !== res);
          }
        } else {
          profile.qualities.push(res);
          profile.qualities.sort((a, b) => RESOLUTIONS.indexOf(a) - RESOLUTIONS.indexOf(b));
        }
        renderFilters();
        scheduleEncode();
      });
      qWrap.appendChild(btn);
    }

    const lWrap = $('langChips');
    lWrap.innerHTML = '';
    for (const lang of LANG_OPTIONS) {
      const active = profile.preferredLangs.includes(lang.code);
      const btn = document.createElement('button');
      btn.className = 'chip' + (active ? ' active' : '');
      btn.textContent = lang.label;
      btn.addEventListener('click', () => {
        if (profile.preferredLangs.includes(lang.code)) {
          profile.preferredLangs = profile.preferredLangs.filter((x) => x !== lang.code);
        } else {
          profile.preferredLangs.push(lang.code);
        }
        renderFilters();
        scheduleEncode();
      });
      lWrap.appendChild(btn);
    }

    $('includeUnknownQuality').checked = profile.includeUnknownQuality !== false;
    $('blockCam').checked = Boolean(profile.blockCam);
    $('useProxy').checked = Boolean(profile.useProxy);
    $('maxPerResolution').value = String(profile.maxPerResolution || 0);
    $('minSizeMb').value = String(profile.minSizeMb || 0);
    $('maxSizeGb').value = String(profile.maxSizeGb || 0);
    $('groupBy').value = profile.groupBy || 'default';
    $('sortBy').value = profile.sortBy || 'quality';
    $('enableCatalogs').checked = profile.enableCatalogs !== false;
  }

  function renderFormatter() {
    const profile = getActiveProfile();
    const wrap = $('formatterPresets');
    wrap.innerHTML = '';
    for (const preset of Object.values(state.presets)) {
      const el = document.createElement('div');
      el.className = 'preset-card' + (profile.formatterPreset === preset.id ? ' active' : '');
      el.innerHTML = `<strong>${escapeHtml(preset.label)}</strong><small>${escapeHtml(preset.description)}</small>`;
      el.addEventListener('click', () => {
        profile.formatterPreset = preset.id;
        renderFormatter();
        scheduleEncode();
      });
      wrap.appendChild(el);
    }
    updateFormatterPreview();
  }

  function updateFormatterPreview() {
    const profile = getActiveProfile();
    const preset = state.presets[profile.formatterPreset] || state.presets.modern;
    if (!preset) return;
    const sample = {
      provider: 'VMovies',
      quality: '1080P',
      server: 'HubCloud Direct',
      title: 'Inception (2010) Dual Audio WEB-DL',
      type: 'mp4',
      typeUpper: 'MP4',
      size: '2.45 GB',
      sizeLine: '💾 2.45 GB',
      sizeSep: ' · 2.45 GB',
      langLine: '🔊 Hindi / English',
      langSep: ' · 🔊 Hindi / English',
      tags: 'x264 · Fast',
      tagsLine: '🏷 x264 · Fast',
    };
    const fill = (tpl) =>
      tpl
        .replace(/\{([a-zA-Z0-9_]+)\}/g, (_, k) => sample[k] || '')
        .split('\n')
        .map((l) => l.replace(/\s{2,}/g, ' ').trim())
        .filter(Boolean)
        .join('\n');

    $('previewName').textContent = fill(preset.nameTemplate);
    $('previewDesc').textContent = fill(preset.descTemplate);
  }

  function renderCatalogs() {
    const profile = getActiveProfile();
    const wrap = $('catalogsList');
    wrap.innerHTML = '';
    const activeProviders = state.providers.filter((p) => profile.providers.includes(p.value));
    if (activeProviders.length === 0) {
      wrap.innerHTML = '<div class="empty-state">Select providers in Sources tab first.</div>';
      return;
    }
    for (const p of activeProviders) {
      const hidden = profile.hiddenCatalogs.includes(p.value);
      const row = document.createElement('label');
      row.className = 'catalog-item';
      row.innerHTML = `<span>${escapeHtml(p.displayName)}</span><input type="checkbox" class="switch" ${hidden ? '' : 'checked'} />`;
      row.querySelector('input').addEventListener('change', (e) => {
        if (e.target.checked) {
          profile.hiddenCatalogs = profile.hiddenCatalogs.filter((x) => x !== p.value);
        } else if (!profile.hiddenCatalogs.includes(p.value)) {
          profile.hiddenCatalogs.push(p.value);
        }
        scheduleEncode();
      });
      wrap.appendChild(row);
    }
  }

  function renderAll() {
    renderProfiles();
    renderProviders();
    renderFilters();
    renderFormatter();
    renderCatalogs();
    scheduleEncode();
  }

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function bindEvents() {
    // Tabs
    document.querySelectorAll('.tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
        document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
        btn.classList.add('active');
        $('tab-' + btn.dataset.tab).classList.add('active');
      });
    });

    // Category filter pills
    document.querySelectorAll('#categoryFilterPills .pill').forEach((pill) => {
      pill.addEventListener('click', () => {
        document.querySelectorAll('#categoryFilterPills .pill').forEach((x) => x.classList.remove('active'));
        pill.classList.add('active');
        state.filterCat = pill.dataset.cat;
        renderProviders();
      });
    });

    // Quick presets
    document.querySelectorAll('[data-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const profile = getActiveProfile();
        const type = btn.dataset.preset;
        if (type === 'default') profile.providers = [...state.defaults.providers];
        else if (type === 'india') {
          profile.providers = state.providers
            .filter((p) => !p.disabled && (p.type === 'india' || ['vega', 'drive', 'hdhub4u', '4khdhub', 'movies4u'].includes(p.value)))
            .map((p) => p.value);
        } else if (type === 'anime') {
          profile.providers = state.providers
            .filter((p) => !p.disabled && p.type === 'anime')
            .map((p) => p.value);
        } else if (type === 'all') {
          profile.providers = state.providers.filter((p) => !p.disabled).map((p) => p.value);
        } else if (type === 'clear') {
          profile.providers = [];
        }
        renderProviders();
        renderCatalogs();
        scheduleEncode();
        showToast('Preset applied!');
      });
    });

    $('sourceSearch').addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      renderProviders();
    });

    // Filters
    const bindCheck = (id, key) => {
      $(id).addEventListener('change', (e) => {
        getActiveProfile()[key] = e.target.checked;
        scheduleEncode();
      });
    };
    const bindVal = (id, key, isNum = false) => {
      $(id).addEventListener('change', (e) => {
        getActiveProfile()[key] = isNum ? Number(e.target.value) : e.target.value;
        scheduleEncode();
      });
    };
    bindCheck('includeUnknownQuality', 'includeUnknownQuality');
    bindCheck('blockCam', 'blockCam');
    bindCheck('useProxy', 'useProxy');
    bindCheck('enableCatalogs', 'enableCatalogs');
    bindVal('maxPerResolution', 'maxPerResolution', true);
    bindVal('minSizeMb', 'minSizeMb', true);
    bindVal('maxSizeGb', 'maxSizeGb', true);
    bindVal('groupBy', 'groupBy');
    bindVal('sortBy', 'sortBy');

    // New profile
    $('newProfileBtn').addEventListener('click', () => {
      const name = prompt('New profile name (e.g. TV, Hindi, Anime):', `Profile ${state.profiles.length + 1}`);
      if (!name || !name.trim()) return;
      const np = { ...structuredClone(getActiveProfile()), id: makeId(), name: name.trim().slice(0, 30) };
      state.profiles.push(np);
      state.activeProfileId = np.id;
      renderAll();
      showToast(`Created "${np.name}"`);
    });

    // Copy URL
    $('copyUrlBtn').addEventListener('click', async () => {
      const val = $('addonUrlInput').value;
      try {
        await navigator.clipboard.writeText(val);
        showToast('Addon link copied! Paste in Stremio / Nuvio.');
      } catch {
        $('addonUrlInput').select();
        document.execCommand('copy');
        showToast('Addon link copied!');
      }
    });

    // Sync providers
    $('syncBtn').addEventListener('click', async () => {
      const btn = $('syncBtn');
      btn.classList.add('spinning');
      try {
        await fetch('/api/sync', { method: 'POST' });
        await fetchProviders();
        showToast('Providers refreshed!');
      } catch {
        showToast('Sync failed. Try again.');
      } finally {
        btn.classList.remove('spinning');
      }
    });
  }

  async function fetchProviders() {
    const res = await fetch('/api/providers');
    const data = await res.json();
    state.providers = Array.isArray(data.providers) ? data.providers : [];
    state.defaults = data.defaults;
    state.presets = data.presets || {};
    state.repo = data.repo || 'Zenda-Cross/vega-providers';
    state.lastSyncAt = data.lastSyncAt;
    const synced = data.lastSyncAt ? new Date(data.lastSyncAt).toLocaleTimeString() : 'just now';
    $('repoInfo').textContent = `Source: ${state.repo} · ${state.providers.length} providers · Synced ${synced}`;
  }

  async function init() {
    bindEvents();
    try {
      await fetchProviders();
      loadProfiles(state.defaults);
      renderAll();
    } catch (err) {
      $('providersGrid').innerHTML = `<div class="empty-state">Failed to load providers: ${escapeHtml(err.message)}</div>`;
      $('repoInfo').textContent = 'Could not reach provider registry';
    }
  }

  init();
})();
