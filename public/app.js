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

  const PROFILE_ID_RE = /^p_[a-z0-9]{6,24}$/;

  function makeId() {
    const bytes = new Uint8Array(6);
    if (window.crypto && window.crypto.getRandomValues) {
      window.crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < 6; i += 1) bytes[i] = Math.floor(Math.random() * 256);
    }
    return 'p_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  function makeEditKey() {
    const bytes = new Uint8Array(16);
    if (window.crypto && window.crypto.getRandomValues) {
      window.crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
    }
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  function setSyncBadge(mode, text) {
    const el = $('syncStatus');
    if (!el) return;
    el.className = `sync-status ${mode}`;
    el.textContent = text;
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

  function profileConfigPayload(profile) {
    const { id, editKey, readOnly, cncverseUrl, showCncCatalog, ...cfg } = profile;
    return {
      ...cfg,
      providers: Array.isArray(cfg.providers)
        ? cfg.providers.filter((p) => String(p).toLowerCase() !== 'cncverse')
        : [],
      hiddenCatalogs: Array.isArray(cfg.hiddenCatalogs)
        ? cfg.hiddenCatalogs.filter((c) => String(c).toLowerCase() !== 'cncverse')
        : [],
    };
  }

  async function loadProfiles(defaults) {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
      if (saved && Array.isArray(saved.profiles) && saved.profiles.length > 0) {
        state.profiles = saved.profiles.map((p) => {
          const { cncverseUrl, showCncCatalog, ...rest } = p;
          return {
            ...rest,
            providers: Array.isArray(rest.providers)
              ? rest.providers.filter((x) => String(x).toLowerCase() !== 'cncverse')
              : [...defaults.providers],
            hiddenCatalogs: Array.isArray(rest.hiddenCatalogs)
              ? rest.hiddenCatalogs.filter((x) => String(x).toLowerCase() !== 'cncverse')
              : [],
            id: PROFILE_ID_RE.test(String(rest.id || '')) ? rest.id : makeId(),
            editKey: rest.editKey || makeEditKey(),
          };
        });
        state.activeProfileId = saved.activeProfileId || state.profiles[0].id;
        if (!state.profiles.some((p) => p.id === state.activeProfileId)) {
          state.activeProfileId = state.profiles[0].id;
        }
      }
    } catch {
      // Ignore parse error
    }

    if (state.profiles.length === 0) {
      const firstId = makeId();
      state.profiles = [{ id: firstId, editKey: makeEditKey(), ...structuredClone(defaults), name: 'Main' }];
      state.activeProfileId = firstId;
    }

    const params = new URLSearchParams(window.location.search);

    // If opened from /p/:profileId/configure
    const profileParam = params.get('profile');
    if (profileParam && PROFILE_ID_RE.test(profileParam)) {
      const localMatch = state.profiles.find((p) => p.id === profileParam);
      if (localMatch) {
        state.activeProfileId = localMatch.id;
      } else {
        try {
          const res = await fetch(`/api/profiles/${encodeURIComponent(profileParam)}`);
          if (res.ok) {
            const data = await res.json();
            state.profiles.push({
              id: data.id,
              readOnly: true,
              ...defaults,
              ...(data.config || {}),
            });
            state.activeProfileId = data.id;
          }
        } catch {
          // Ignore fetch failure
        }
      }
    }

    // Legacy ?cfg=... support
    const cfgParam = params.get('cfg');
    if (cfgParam) {
      try {
        const padded = cfgParam.replace(/-/g, '+').replace(/_/g, '/');
        const raw = JSON.parse(atob(padded));
        if (raw && typeof raw === 'object') {
          const importedId = makeId();
          const imported = {
            id: importedId,
            editKey: makeEditKey(),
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
            turboBoost: raw.tb === 1,
          };
          state.profiles.push(imported);
          state.activeProfileId = importedId;
        }
      } catch {
        // Ignore invalid cfg query param
      }
    }
    saveProfiles();
  }

  function setDualUrls(origin, profileId) {
    const vegaUrl = `${origin}/p/${profileId}/vega/manifest.json`;
    const eclipsiaUrl = `${origin}/p/${profileId}/eclipsia/manifest.json`;
    $('vegaUrlInput').value = vegaUrl;
    $('installVegaBtn').href = vegaUrl.replace(/^https?:\/\//i, 'stremio://');
    $('eclipsiaUrlInput').value = eclipsiaUrl;
    $('installEclipsiaBtn').href = eclipsiaUrl.replace(/^https?:\/\//i, 'stremio://');
  }

  function scheduleEncode() {
    saveProfiles();
    updateStats();
    updateFormatterPreview();
    const profile = getActiveProfile();
    setDualUrls(window.location.origin, profile.id);

    if (profile.readOnly) {
      setSyncBadge('err', '● View only');
      return;
    }

    setSyncBadge('saving', '● Syncing...');
    clearTimeout(state.encodeTimer);
    state.encodeTimer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/profiles/${encodeURIComponent(profile.id)}`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            'X-Edit-Key': profile.editKey || '',
          },
          body: JSON.stringify({
            editKey: profile.editKey || '',
            config: profileConfigPayload(profile),
          }),
        });
        const data = await res.json();
        if (!res.ok) {
          setSyncBadge('err', '● Locked');
          if (data && data.error) showToast(data.error);
          return;
        }
        if (data.editKey) {
          profile.editKey = data.editKey;
          saveProfiles();
        }
        if (data.vegaManifestUrl && data.eclipsiaManifestUrl) {
          $('vegaUrlInput').value = data.vegaManifestUrl;
          $('installVegaBtn').href = data.vegaManifestUrl.replace(/^https?:\/\//i, 'stremio://');
          $('eclipsiaUrlInput').value = data.eclipsiaManifestUrl;
          $('installEclipsiaBtn').href = data.eclipsiaManifestUrl.replace(/^https?:\/\//i, 'stremio://');
        }
        setSyncBadge('ok', '● Synced');
      } catch {
        setSyncBadge('err', '● Offline');
      }
    }, 200);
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
          if (!p.readOnly) {
            fetch(`/api/profiles/${encodeURIComponent(p.id)}`, {
              method: 'DELETE',
              headers: { 'X-Edit-Key': p.editKey || '' },
            }).catch(() => {});
          }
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

    const mode = profile.catalogMode || 'providers';
    $('statCatalogs').textContent = profile.enableCatalogs ? 'ON' : 'OFF';
    if (!profile.enableCatalogs) {
      $('statCatalogsSub').textContent = 'Streams only';
    } else if (mode === 'unified') {
      const uniVisible = UNI_CATALOG_ROWS.filter((c) => !profile.hiddenCatalogs.includes(c.id)).length;
      $('statCatalogsSub').textContent = `Unified (${uniVisible} rows)`;
    } else {
      const visibleCats = profile.providers.filter((id) => !id.startsWith('ec_') && !profile.hiddenCatalogs.includes(id)).length;
      $('statCatalogsSub').textContent = `${Math.min(visibleCats, 18)} home rows`;
    }

    const preset = state.presets[profile.formatterPreset];
    $('statFormat').textContent = preset ? preset.label.replace('Vega ', '') : 'Modern';
  }

  const LANG_LABEL_MAP = {
    en: 'English',
    hi: 'Hindi',
    ta: 'Tamil',
    te: 'Telugu',
    ml: 'Malayalam',
    kn: 'Kannada',
    bn: 'Bengali',
    pa: 'Punjabi',
    ja: 'Japanese',
    jp: 'Japanese',
    ko: 'Korean',
    kr: 'Korean',
    zh: 'Chinese',
    fr: 'French',
    it: 'Italian',
    es: 'Spanish',
    pt: 'Portuguese',
    ar: 'Arabic',
  };

  function formatProviderLangs(langs) {
    if (!Array.isArray(langs) || langs.length === 0) return [];
    const out = [];
    const seen = new Set();
    for (const raw of langs) {
      const code = String(raw || '').toLowerCase().trim();
      if (!code) continue;
      const label = LANG_LABEL_MAP[code] || code.toUpperCase();
      if (seen.has(label)) continue;
      seen.add(label);
      out.push({ code, label });
    }
    return out;
  }

  function renderProviders() {
    const profile = getActiveProfile();
    const activeSet = new Set(profile.providers);
    const q = state.searchQuery.trim().toLowerCase();

    const filtered = state.providers.filter((p) => {
      if (state.filterCat === 'active' && !activeSet.has(p.value)) return false;
      if (
        ['global', 'india', 'anime', 'english', 'eclipsia'].includes(state.filterCat) &&
        String(p.type || '').toLowerCase() !== state.filterCat
      ) {
        return false;
      }
      const langNames = formatProviderLangs(p.langs).map((l) => l.label).join(' ');
      if (
        q &&
        !`${p.displayName} ${p.value} ${p.type} ${p.description || ''} ${langNames}`.toLowerCase().includes(q)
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

      const langList = formatProviderLangs(p.langs);
      const langsHtml =
        p.source === 'eclipsia' && langList.length > 0
          ? `<div class="p-langs">${langList
              .map(
                (l) =>
                  `<span class="p-lang-tag${l.label === 'Hindi' ? ' lang-hi' : ''}">${escapeHtml(l.label)}</span>`
              )
              .join('')}</div>`
          : '';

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
          ${langsHtml}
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
    $('turboBoost').checked = Boolean(profile.turboBoost);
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

  const UNI_CATALOG_ROWS = [
    { id: 'uni_movie_top', name: 'Popular Movies (IMDb / TMDB)' },
    { id: 'uni_series_top', name: 'Popular Series (IMDb / TMDB)' },
    { id: 'uni_movie_year', name: 'New Movies' },
    { id: 'uni_series_year', name: 'New Series' },
    { id: 'uni_movie_rating', name: 'Top Rated Movies' },
    { id: 'uni_series_rating', name: 'Top Rated Series' },
  ];

  function renderCatalogs() {
    const profile = getActiveProfile();
    const wrap = $('catalogsList');
    const modeEl = $('catalogMode');
    const heading = $('catalogsHeading');
    const sub = $('catalogsSub');

    const mode = profile.catalogMode || 'providers';
    if (modeEl) modeEl.value = mode;

    wrap.innerHTML = '';
    if (mode === 'unified') {
      if (heading) heading.textContent = 'Unified Catalog Rows';
      if (sub) sub.textContent = 'Kisi bhi title par Play dabane par aapke SAARE active providers ek saath aayenge!';
      for (const c of UNI_CATALOG_ROWS) {
        const hidden = profile.hiddenCatalogs.includes(c.id);
        const row = document.createElement('label');
        row.className = 'catalog-item';
        row.innerHTML = `<span>${escapeHtml(c.name)}</span><input type="checkbox" class="switch" ${hidden ? '' : 'checked'} />`;
        row.querySelector('input').addEventListener('change', (e) => {
          if (e.target.checked) {
            profile.hiddenCatalogs = profile.hiddenCatalogs.filter((x) => x !== c.id);
          } else if (!profile.hiddenCatalogs.includes(c.id)) {
            profile.hiddenCatalogs.push(c.id);
          }
          scheduleEncode();
        });
        wrap.appendChild(row);
      }
      return;
    }

    if (heading) heading.textContent = 'Active Provider Catalog Rows';
    if (sub) sub.textContent = 'Uncheck karke kisi provider ka home row hide karein (streams phir bhi milengi)';
    const activeProviders = state.providers.filter(
      (p) => profile.providers.includes(p.value) && !p.streamOnly && !String(p.value).startsWith('ec_')
    );
    if (activeProviders.length === 0) {
      wrap.innerHTML = '<div class="empty-state">Select Vega catalog providers in Sources tab (Eclipsia sources are stream-only for IMDb/TMDB titles).</div>';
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
            .filter(
              (p) =>
                !p.disabled &&
                (p.type === 'india' ||
                  ['vega', 'drive', 'hdhub4u', '4khdhub', 'movies4u', 'ec_soryn', 'ec_karnis', 'ec_phraxis', 'ec_mavonyx'].includes(p.value))
            )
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
    bindCheck('turboBoost', 'turboBoost');
    bindCheck('enableCatalogs', 'enableCatalogs');
    bindVal('maxPerResolution', 'maxPerResolution', true);
    bindVal('minSizeMb', 'minSizeMb', true);
    bindVal('maxSizeGb', 'maxSizeGb', true);
    bindVal('groupBy', 'groupBy');
    bindVal('sortBy', 'sortBy');
    $('catalogMode').addEventListener('change', (e) => {
      getActiveProfile().catalogMode = e.target.value;
      renderCatalogs();
      scheduleEncode();
    });

    // New profile
    $('newProfileBtn').addEventListener('click', () => {
      const name = prompt('New profile name (e.g. TV, Hindi, Anime):', `Profile ${state.profiles.length + 1}`);
      if (!name || !name.trim()) return;
      const np = {
        ...profileConfigPayload(getActiveProfile()),
        id: makeId(),
        editKey: makeEditKey(),
        readOnly: false,
        name: name.trim().slice(0, 30),
      };
      state.profiles.push(np);
      state.activeProfileId = np.id;
      renderAll();
      showToast(`Created "${np.name}"`);
    });

    const copyInputUrl = async (inputId, label) => {
      const el = $(inputId);
      const val = el ? el.value : '';
      try {
        await navigator.clipboard.writeText(val);
      } catch {
        if (el) {
          el.select();
          document.execCommand('copy');
        }
      }
      showToast(`${label} link copied! Paste in Nuvio / Stremio.`);
    };
    $('copyVegaBtn').addEventListener('click', () => copyInputUrl('vegaUrlInput', 'Vega'));
    $('copyEclipsiaBtn').addEventListener('click', () => copyInputUrl('eclipsiaUrlInput', 'Eclipsia'));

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
      await loadProfiles(state.defaults);
      renderAll();
    } catch (err) {
      $('providersGrid').innerHTML = `<div class="empty-state">Failed to load providers: ${escapeHtml(err.message)}</div>`;
      $('repoInfo').textContent = 'Could not reach provider registry';
    }
  }

  init();
})();
