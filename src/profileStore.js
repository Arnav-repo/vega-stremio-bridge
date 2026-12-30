'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const axios = require('axios');
const { DEFAULT_CONFIG, normalizeConfig } = require('./config');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DATA_FILE = path.join(DATA_DIR, 'profiles.json');
const PROFILE_ID_RE = /^p_[a-z0-9]{6,24}$/;

// Optional cloud persistence (zero credit card options) so profiles survive Render redeploys:
// 1. Upstash Redis REST API (UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN)
// 2. GitHub Gist (PROFILE_GIST_ID + PROFILE_GITHUB_TOKEN)
const UPSTASH_URL = (process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/\/+$/, '');
const UPSTASH_TOKEN = (process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
const GIST_ID = (process.env.PROFILE_GIST_ID || '').trim();
const GIST_TOKEN = (process.env.PROFILE_GITHUB_TOKEN || '').trim();
const UPSTASH_KEY = process.env.UPSTASH_PROFILES_KEY || 'vega_bridge_profiles_v1';
const GIST_FILENAME = 'vega-bridge-profiles.json';

function isValidProfileId(id) {
  return PROFILE_ID_RE.test(String(id || ''));
}

function generateProfileId() {
  return `p_${crypto.randomBytes(6).toString('hex')}`;
}

function generateEditKey() {
  return crypto.randomBytes(16).toString('hex');
}

function safeCompare(a, b) {
  const bufA = Buffer.from(String(a || ''));
  const bufB = Buffer.from(String(b || ''));
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

class ProfileStore {
  constructor() {
    this.profiles = new Map(); // id -> { id, config, editKeyHash, updatedAt, createdAt }
    this.loaded = false;
    this.saveQueue = Promise.resolve();
    this.storageMode = this.detectStorageMode();
  }

  detectStorageMode() {
    if (UPSTASH_URL && UPSTASH_TOKEN) return 'upstash';
    if (GIST_ID && GIST_TOKEN) return 'gist';
    return 'local';
  }

  hashKey(editKey) {
    return crypto.createHash('sha256').update(String(editKey || '')).digest('hex');
  }

  serializeAll() {
    const obj = {};
    for (const [id, rec] of this.profiles.entries()) {
      obj[id] = rec;
    }
    return JSON.stringify(obj, null, 2);
  }

  hydrateFromObject(obj) {
    if (!obj || typeof obj !== 'object') return;
    for (const [id, rec] of Object.entries(obj)) {
      if (!isValidProfileId(id) || !rec || typeof rec !== 'object') continue;
      this.profiles.set(id, {
        id,
        config: normalizeConfig(rec.config || rec),
        editKeyHash: typeof rec.editKeyHash === 'string' ? rec.editKeyHash : '',
        createdAt: Number(rec.createdAt) || Date.now(),
        updatedAt: Number(rec.updatedAt) || Date.now(),
      });
    }
  }

  async init() {
    if (this.loaded) return;
    this.loaded = true;

    // 1. Always load local file first if present
    try {
      if (fs.existsSync(DATA_FILE)) {
        const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
        this.hydrateFromObject(raw);
      }
    } catch (err) {
      console.warn('[ProfileStore] Local load failed:', err.message);
    }

    // 2. Load from optional remote store if configured (wins over local)
    if (this.storageMode === 'upstash') {
      try {
        const res = await axios.get(`${UPSTASH_URL}/get/${encodeURIComponent(UPSTASH_KEY)}`, {
          headers: { Authorization: `Bearer ${UPSTASH_TOKEN}` },
          timeout: 8000,
        });
        if (res.data && res.data.result) {
          this.hydrateFromObject(JSON.parse(res.data.result));
          console.log(`[ProfileStore] Loaded ${this.profiles.size} profiles from Upstash Redis`);
        }
      } catch (err) {
        console.warn('[ProfileStore] Upstash load failed:', err.message);
      }
    } else if (this.storageMode === 'gist') {
      try {
        const res = await axios.get(`https://api.github.com/gists/${GIST_ID}`, {
          headers: {
            Authorization: `Bearer ${GIST_TOKEN}`,
            Accept: 'application/vnd.github+json',
          },
          timeout: 8000,
        });
        const file = res.data && res.data.files && res.data.files[GIST_FILENAME];
        if (file && file.content) {
          this.hydrateFromObject(JSON.parse(file.content));
          console.log(`[ProfileStore] Loaded ${this.profiles.size} profiles from GitHub Gist`);
        }
      } catch (err) {
        console.warn('[ProfileStore] Gist load failed:', err.message);
      }
    }

    console.log(`[ProfileStore] Ready (${this.storageMode}, ${this.profiles.size} profiles)`);
  }

  persist() {
    const serialized = this.serializeAll();
    this.saveQueue = this.saveQueue
      .then(async () => {
        // Always write local file atomically
        try {
          fs.mkdirSync(DATA_DIR, { recursive: true });
          const tmp = `${DATA_FILE}.tmp`;
          fs.writeFileSync(tmp, serialized, 'utf8');
          fs.renameSync(tmp, DATA_FILE);
        } catch (err) {
          console.warn('[ProfileStore] Local save failed:', err.message);
        }

        // Optional remote persistence
        if (this.storageMode === 'upstash') {
          try {
            await axios.post(
              `${UPSTASH_URL}/set/${encodeURIComponent(UPSTASH_KEY)}`,
              serialized,
              {
                headers: {
                  Authorization: `Bearer ${UPSTASH_TOKEN}`,
                  'Content-Type': 'text/plain',
                },
                timeout: 8000,
              }
            );
          } catch (err) {
            console.warn('[ProfileStore] Upstash save failed:', err.message);
          }
        } else if (this.storageMode === 'gist') {
          try {
            await axios.patch(
              `https://api.github.com/gists/${GIST_ID}`,
              { files: { [GIST_FILENAME]: { content: serialized } } },
              {
                headers: {
                  Authorization: `Bearer ${GIST_TOKEN}`,
                  Accept: 'application/vnd.github+json',
                },
                timeout: 8000,
              }
            );
          } catch (err) {
            console.warn('[ProfileStore] Gist save failed:', err.message);
          }
        }
      })
      .catch(() => {});
    return this.saveQueue;
  }

  getProfile(id) {
    if (!isValidProfileId(id)) return null;
    const rec = this.profiles.get(id);
    if (!rec) return null;
    return {
      id: rec.id,
      config: rec.config,
      updatedAt: rec.updatedAt,
      createdAt: rec.createdAt,
      hasLock: Boolean(rec.editKeyHash),
    };
  }

  createProfile(configInput, desiredId = '', desiredEditKey = '') {
    const id = isValidProfileId(desiredId) && !this.profiles.has(desiredId)
      ? desiredId
      : generateProfileId();
    const editKey = desiredEditKey && String(desiredEditKey).length >= 12
      ? String(desiredEditKey)
      : generateEditKey();
    const now = Date.now();
    const rec = {
      id,
      config: normalizeConfig(configInput || DEFAULT_CONFIG),
      editKeyHash: this.hashKey(editKey),
      createdAt: now,
      updatedAt: now,
    };
    this.profiles.set(id, rec);
    this.persist();
    return {
      id: rec.id,
      config: rec.config,
      editKey,
      updatedAt: rec.updatedAt,
      createdAt: rec.createdAt,
    };
  }

  updateProfile(id, configInput, editKey) {
    if (!isValidProfileId(id)) {
      return { error: 'Invalid profile ID', status: 400 };
    }
    const existing = this.profiles.get(id);
    if (!existing) {
      // Allow seamless re-hydration under the same profile ID after a fresh container restart
      const created = this.createProfile(configInput, id, editKey);
      return { ok: true, profile: created, restored: true };
    }
    if (existing.editKeyHash) {
      if (!editKey || !safeCompare(this.hashKey(editKey), existing.editKeyHash)) {
        return { error: 'This profile belongs to another browser/device', status: 403 };
      }
    }
    existing.config = normalizeConfig(configInput);
    existing.updatedAt = Date.now();
    this.profiles.set(id, existing);
    this.persist();
    return {
      ok: true,
      profile: {
        id: existing.id,
        config: existing.config,
        updatedAt: existing.updatedAt,
        createdAt: existing.createdAt,
      },
    };
  }

  deleteProfile(id, editKey) {
    if (!isValidProfileId(id)) return { error: 'Invalid profile ID', status: 400 };
    const existing = this.profiles.get(id);
    if (!existing) return { ok: true };
    if (existing.editKeyHash && (!editKey || !safeCompare(this.hashKey(editKey), existing.editKeyHash))) {
      return { error: 'This profile belongs to another browser/device', status: 403 };
    }
    this.profiles.delete(id);
    this.persist();
    return { ok: true };
  }
}

module.exports = {
  ProfileStore,
  isValidProfileId,
};
