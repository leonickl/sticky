import Gio from "gi://Gio";
import GLib from "gi://GLib";
import Soup from "gi://Soup?version=3.0";

import { Note, INote, Style } from "./util.js";
import { load_notes, save_note, delete_note } from "./store.js";

export interface SupabaseConfig {
  url: string;
  /** Supabase publishable key. */
  publishableKey: string;
  email: string;
  password: string;
}

interface SupabaseSession {
  access_token: string;
  refresh_token: string;
  expires_at?: number; // unix seconds
  user?: { id?: string; email?: string };
}

interface RemoteNote {
  id: string;
  user_id?: string;
  content: string;
  style: number;
  tags: { name: string; start: number; end: number }[];
  modified_at: string;
  width: number;
  height: number;
  is_open: boolean;
  version: number;
  deleted_at?: string | null;
}

interface Tombstones {
  [uuid: string]: string; // deleted at ISO
}

const decoder = new TextDecoder();
const encoder = new TextEncoder();

const CONFIG_DIR = Gio.file_new_for_path(
  GLib.build_filenamev([GLib.get_user_config_dir(), "com.vixalien.sticky"]),
);

const CONFIG_FILE = Gio.file_new_for_path(
  GLib.build_filenamev([CONFIG_DIR.get_path()!, "supabase.json"]),
);

const SESSION_FILE = Gio.file_new_for_path(
  GLib.build_filenamev([CONFIG_DIR.get_path()!, "supabase-session.json"]),
);

const TOMBSTONES_FILE = Gio.file_new_for_path(
  GLib.build_filenamev([CONFIG_DIR.get_path()!, "supabase-tombstones.json"]),
);

const SYNC_STATE_FILE = Gio.file_new_for_path(
  GLib.build_filenamev([CONFIG_DIR.get_path()!, "supabase-sync-state.json"]),
);

interface SyncStateEntry {
  lastSyncedModifiedAt: string;
  lastSyncedContent: string;
}

type SyncState = Record<string, SyncStateEntry>;

function loadSyncState(): SyncState {
  return readJsonFile<SyncState>(SYNC_STATE_FILE) ?? {};
}

function saveSyncState(state: SyncState) {
  writeJsonFile(SYNC_STATE_FILE, state);
}

function ensureConfigDir() {
  try {
    CONFIG_DIR.make_directory_with_parents(null);
  } catch (e: any) {
    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS)) {
      // ignore; will fail later when reading/writing
    }
  }
}

function readJsonFile<T>(file: Gio.File): T | null {
  try {
    const [ok, contents] = file.load_contents(null);
    if (!ok) return null;
    return JSON.parse(decoder.decode(contents)) as T;
  } catch (_e) {
    return null;
  }
}

function writeJsonFile(file: Gio.File, data: unknown) {
  ensureConfigDir();
  const bytes = encoder.encode(JSON.stringify(data, null, 2));
  file.replace_contents(bytes, null, false, Gio.FileCreateFlags.NONE, null);
}

export function loadSyncConfig(): SupabaseConfig | null {
  const cfg = readJsonFile<any>(CONFIG_FILE);
  const publishableKey = cfg?.publishableKey;
  if (!cfg?.url || !publishableKey || !cfg?.email || !cfg?.password) return null;
  return {
    url: String(cfg.url).replace(/\/$/, ""),
    publishableKey: String(publishableKey),
    email: String(cfg.email),
    password: String(cfg.password),
  };
}

export function hasSyncConfig(): boolean {
  return loadSyncConfig() !== null;
}

export function getSyncConfigPath(): string {
  return CONFIG_FILE.get_path()!;
}

export function saveSyncConfig(cfg: SupabaseConfig) {
  writeJsonFile(CONFIG_FILE, cfg);
}

export function clearSyncConfig() {
  try { CONFIG_FILE.delete(null); } catch (_e) {}
  clearSession();
}

function loadSession(): SupabaseSession | null {
  return readJsonFile<SupabaseSession>(SESSION_FILE);
}

function saveSession(session: SupabaseSession) {
  writeJsonFile(SESSION_FILE, session);
}

export function clearSession() {
  try {
    SESSION_FILE.delete(null);
  } catch (_e) {
    // ignore
  }
}

function loadTombstones(): Tombstones {
  return readJsonFile<Tombstones>(TOMBSTONES_FILE) ?? {};
}

function saveTombstones(t: Tombstones) {
  writeJsonFile(TOMBSTONES_FILE, t);
}

export function recordDeletion(uuid: string) {
  const t = loadTombstones();
  t[uuid] = new Date().toISOString();
  saveTombstones(t);
}

function pruneTombstones(t: Tombstones, existingRemoteIds: Set<string>) {
  // keep tombstones that still matter (remote still has the note) or are recent (<30 days)
  const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
  let changed = false;
  for (const [id, iso] of Object.entries(t)) {
    const ts = Date.parse(iso);
    if (!existingRemoteIds.has(id) && (Number.isNaN(ts) || ts < cutoff)) {
      delete t[id];
      changed = true;
    }
  }
  if (changed) saveTombstones(t);
}

class SyncError extends Error {
  status: number;
  body: string;
  constructor(message: string, status: number, body: string) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

function httpJson(
  session: Soup.Session,
  method: string,
  url: string,
  headers: Record<string, string>,
  body?: unknown,
): { status: number; data: any; text: string } {
  const msg = Soup.Message.new(method, url);
  if (!msg) throw new Error(`Failed to create request for ${url}`);

  const reqHeaders = (msg as any).get_request_headers?.() ?? (msg as any).request_headers;
  for (const [k, v] of Object.entries(headers)) {
    reqHeaders.append(k, v);
  }
  if (body !== undefined) {
    const encoded = encoder.encode(JSON.stringify(body));
    const bytes = new GLib.Bytes(encoded);
    msg.set_request_body_from_bytes("application/json", bytes);
  }

  const responseBytes = session.send_and_read(msg, null);
  const status = (msg as any).get_status?.() ?? (msg as any).status_code;
  const raw = (responseBytes as any)?.get_data?.();
  const text = raw ? decoder.decode(raw) : "";

  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch (_e) {
    data = null;
  }

  return { status, data, text };
}

function authHeaders(cfg: SupabaseConfig, accessToken: string): Record<string, string> {
  return {
    apikey: cfg.publishableKey,
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    Prefer: "return=representation",
  };
}

function login(session: Soup.Session, cfg: SupabaseConfig): SupabaseSession {
  const { status, data, text } = httpJson(
    session,
    "POST",
    `${cfg.url}/auth/v1/token?grant_type=password`,
    {
      apikey: cfg.publishableKey,
      "Content-Type": "application/json",
    },
    { email: cfg.email, password: cfg.password },
  );

  if (status < 200 || status >= 300) {
    throw new SyncError(
      `Supabase login failed (${status}): ${(data && (data.error_description || data.msg || data.message)) || text}`,
      status,
      text,
    );
  }

  const s: SupabaseSession = {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at: data.expires_at,
    user: data.user ? { id: data.user.id, email: data.user.email } : undefined,
  };
  saveSession(s);
  return s;
}

export function signInWithConfig(cfg: SupabaseConfig): SupabaseSession {
  const soup = new Soup.Session();
  (soup as any).timeout = 15;
  const session = login(soup, cfg);
  return session;
}

export function signUpWithConfig(cfg: SupabaseConfig): { session: SupabaseSession | null; message: string } {
  const soup = new Soup.Session();
  (soup as any).timeout = 15;
  const { status, data, text } = httpJson(
    soup,
    "POST",
    `${cfg.url}/auth/v1/signup`,
    {
      apikey: cfg.publishableKey,
      "Content-Type": "application/json",
    },
    { email: cfg.email, password: cfg.password },
  );

  if (status < 200 || status >= 300) {
    throw new SyncError(
      `Supabase sign up failed (${status}): ${(data && (data.error_description || data.msg || data.message)) || text}`,
      status,
      text,
    );
  }

  if (data?.access_token) {
    const s: SupabaseSession = {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_at: data.expires_at,
      user: data.user ? { id: data.user.id, email: data.user.email } : undefined,
    };
    saveSession(s);
    return { session: s, message: "Account created and signed in." };
  }

  return { session: null, message: "Account created. Check your email to confirm, then sign in." };
}

function refreshSession(
  session: Soup.Session,
  cfg: SupabaseConfig,
  refreshToken: string,
): SupabaseSession {
  const { status, data, text } = httpJson(
    session,
    "POST",
    `${cfg.url}/auth/v1/token?grant_type=refresh_token`,
    {
      apikey: cfg.publishableKey,
      "Content-Type": "application/json",
    },
    { refresh_token: refreshToken },
  );

  if (status < 200 || status >= 300) {
    throw new SyncError(
      `Supabase token refresh failed (${status}): ${(data && (data.error_description || data.msg || data.message)) || text}`,
      status,
      text,
    );
  }

  const s: SupabaseSession = {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at: data.expires_at,
    user: data.user ? { id: data.user.id, email: data.user.email } : undefined,
  };
  saveSession(s);
  return s;
}

function getAccessToken(session: Soup.Session, cfg: SupabaseConfig): SupabaseSession {
  const existing = loadSession();
  const now = Math.floor(Date.now() / 1000);

  if (existing?.access_token && existing?.expires_at && existing.expires_at > now + 60) {
    return existing;
  }

  if (existing?.refresh_token) {
    try {
      return refreshSession(session, cfg, existing.refresh_token);
    } catch (e) {
      console.warn("Supabase refresh failed, falling back to password login:", e);
      clearSession();
    }
  }

  return login(session, cfg);
}

function localToRemote(note: Note): RemoteNote {
  return {
    id: note.uuid,
    content: note.content,
    style: note.style,
    tags: note.tags,
    modified_at: note.modified_date.toISOString(),
    width: note.width,
    height: note.height,
    is_open: note.open,
    version: note.v || 1,
    deleted_at: (note as any).deleted_at ?? null,
  };
}

function remoteToINote(remote: RemoteNote): INote {
  return {
    v: 1,
    uuid: remote.id,
    content: remote.content ?? "",
    style: (remote.style as Style) ?? Style.yellow,
    tags: Array.isArray(remote.tags) ? remote.tags : [],
    modified: new Date(remote.modified_at || Date.now()),
    width: remote.width ?? 300,
    height: remote.height ?? 500,
    open: !!remote.is_open,
    deleted_at: remote.deleted_at ?? null,
  };
}

function applyRemoteToLocal(local: Note, remote: RemoteNote) {
  local.content = remote.content ?? "";
  local.style = (remote.style as Style) ?? Style.yellow;
  local.tags = Array.isArray(remote.tags) ? remote.tags : [];
  local.width = remote.width ?? local.width;
  local.height = remote.height ?? local.height;
  local.open = !!remote.is_open;
  (local as any).deleted_at = remote.deleted_at ?? null;
  local.modified_date = new Date(remote.modified_at || Date.now());
}

export interface SyncResult {
  pulled: number;
  pushed: number;
  deletedRemote: number;
  deletedLocal: number;
  conflicts: number;
}

function makeConflictContent(local: string, remote: string): string {
  return [
    "<<<<<<< local (desktop)",
    local,
    "=======",
    remote,
    ">>>>>>> remote (supabase)",
    "",
  ].join("\n");
}

function hasConflictMarkers(content: string): boolean {
  return content.includes("<<<<<<< local") && content.includes(">>>>>>> remote");
}

export async function syncNotes(
  notesList: Gio.ListStore<Note>,
): Promise<SyncResult> {
  const cfg = loadSyncConfig();
  if (!cfg) {
    throw new Error(
      `Supabase sync is not configured. Create ${getSyncConfigPath()} (see supabase/README.md).`,
    );
  }

  // Run the blocking HTTP work off the UI thread.
  return await new Promise<SyncResult>((resolve, reject) => {
    let result: SyncResult | null = null;
    let error: unknown = null;

    GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
      // We do the work in a thread via GLib.Thread is awkward in GJS;
      // instead do it synchronously but in chunks. For small note sets this is fine.
      // (A real async implementation would use libsoup async APIs.)
      try {
        result = syncNotesBlocking(cfg, notesList);
      } catch (e) {
        error = e;
      }
      if (error) reject(error);
      else resolve(result as SyncResult);
      return GLib.SOURCE_REMOVE;
    });
  });
}

function syncNotesBlocking(cfg: SupabaseConfig, notesList: Gio.ListStore<Note>): SyncResult {
  const soup = new Soup.Session();
  (soup as any).timeout = 15;

  const session = getAccessToken(soup, cfg);
  const headers = authHeaders(cfg, session.access_token);

  // Fetch all remote notes
  const remoteNotes = fetchAllRemoteNotes(soup, cfg, headers);
  const remoteById = new Map(remoteNotes.map((n) => [n.id, n]));
  const tombstones = loadTombstones();
  const syncState = loadSyncState();

  // Snapshot local notes
  const localNotes: Note[] = [];
  for (let i = 0; i < notesList.get_n_items(); i++) {
    const n = notesList.get_item(i) as Note | null;
    if (n) localNotes.push(n);
  }
  const localById = new Map(localNotes.map((n) => [n.uuid, n]));

  const result: SyncResult = { pulled: 0, pushed: 0, deletedRemote: 0, deletedLocal: 0, conflicts: 0 };

  // 1) Handle remote notes
  for (const remote of remoteNotes) {
    const local = localById.get(remote.id);
    const tombstone = tombstones[remote.id];

    if (tombstone) {
      const tombstoneTime = Date.parse(tombstone);
      const remoteTime = Date.parse(remote.modified_at);
      if (Number.isNaN(remoteTime) || tombstoneTime >= remoteTime) {
        // local deletion wins (or equal) -> delete remote
        deleteRemoteNote(soup, cfg, headers, remote.id);
        delete tombstones[remote.id];
        delete syncState[remote.id];
        result.deletedRemote++;
        continue;
      } else {
        // remote was modified after local deletion -> resurrect
        delete tombstones[remote.id];
      }
    }

    if (!local) {
      // pull new note
      const note = new Note(remoteToINote(remote));
      notesList.append(note);
      save_note(note);
      localById.set(note.uuid, note);
      syncState[remote.id] = {
        lastSyncedModifiedAt: remote.modified_at,
        lastSyncedContent: remote.content ?? "",
      };
      result.pulled++;
    } else {
      const localTime = local.modified_date.getTime();
      const remoteTime = Date.parse(remote.modified_at);
      if (Number.isNaN(remoteTime)) continue;

      const localContent = local.content ?? "";
      const remoteContent = remote.content ?? "";
      const localDeleted = (local as any).deleted_at ?? null;
      const remoteDeleted = remote.deleted_at ?? null;
      if (Boolean(localDeleted) !== Boolean(remoteDeleted) || localDeleted !== remoteDeleted) {
        // Propagate soft-delete state (wastebasket) using modified_at.
        if (remoteTime > localTime + 1000) {
          applyRemoteToLocal(local, remote);
          save_note(local);
          syncState[remote.id] = { lastSyncedModifiedAt: remote.modified_at, lastSyncedContent: remoteContent };
          result.pulled++;
          continue;
        } else if (localTime > remoteTime + 1000) {
          upsertRemoteNote(soup, cfg, headers, local);
          syncState[remote.id] = { lastSyncedModifiedAt: local.modified_date.toISOString(), lastSyncedContent: localContent };
          result.pushed++;
          continue;
        } else {
          // If timestamps are effectively equal, prefer deleted state.
          if (remoteDeleted && !localDeleted) {
            applyRemoteToLocal(local, remote);
            save_note(local);
            result.pulled++;
          } else if (localDeleted && !remoteDeleted) {
            upsertRemoteNote(soup, cfg, headers, local);
            result.pushed++;
          } else {
            applyRemoteToLocal(local, remote);
            save_note(local);
          }
          syncState[remote.id] = { lastSyncedModifiedAt: remote.modified_at || local.modified_date.toISOString(), lastSyncedContent: remoteContent };
          continue;
        }
      }
      if (localContent === remoteContent) {
        // Content same; sync metadata/fields by newer timestamp.
        if (remoteTime > localTime + 1000) {
          applyRemoteToLocal(local, remote);
          save_note(local);
        } else if (localTime > remoteTime + 1000) {
          upsertRemoteNote(soup, cfg, headers, local);
        }
        syncState[remote.id] = {
          lastSyncedModifiedAt: remote.modified_at,
          lastSyncedContent: remoteContent,
        };
        continue;
      }

      const last = syncState[remote.id];
      const lastTime = last ? Date.parse(last.lastSyncedModifiedAt) : NaN;
      const localChanged = !last || (Number.isFinite(localTime) && localTime > lastTime + 1000) || localContent !== last.lastSyncedContent;
      const remoteChanged = !last || (Number.isFinite(remoteTime) && remoteTime > lastTime + 1000) || remoteContent !== last.lastSyncedContent;

      if (localChanged && remoteChanged) {
        // Conflict: keep both versions in the note content.
        const conflicted = hasConflictMarkers(localContent)
          ? localContent
          : makeConflictContent(localContent, remoteContent);
        local.content = conflicted;
        local.modified_date = new Date();
        save_note(local);
        upsertRemoteNote(soup, cfg, headers, local);
        syncState[remote.id] = {
          lastSyncedModifiedAt: local.modified_date.toISOString(),
          lastSyncedContent: conflicted,
        };
        result.conflicts++;
      } else if (remoteChanged) {
        applyRemoteToLocal(local, remote);
        save_note(local);
        syncState[remote.id] = {
          lastSyncedModifiedAt: remote.modified_at,
          lastSyncedContent: remoteContent,
        };
        result.pulled++;
      } else {
        // local changed only
        upsertRemoteNote(soup, cfg, headers, local);
        syncState[remote.id] = {
          lastSyncedModifiedAt: local.modified_date.toISOString(),
          lastSyncedContent: localContent,
        };
        result.pushed++;
      }
    }
  }

  // 2) Handle local notes not on remote
  for (const local of localNotes) {
    if (remoteById.has(local.uuid)) continue;

    const tombstone = tombstones[local.uuid];
    if (tombstone) {
      // was deleted remotely/locally and remote doesn't have it: remove local copy
      // but only if tombstone is newer than local modified
      const tombstoneTime = Date.parse(tombstone);
      const localTime = local.modified_date.getTime();
      if (Number.isNaN(localTime) || tombstoneTime >= localTime) {
        // delete locally
        const idx = findNoteIndex(notesList, local.uuid);
        if (idx >= 0) notesList.remove(idx);
        delete_note(local.uuid);
        delete tombstones[local.uuid];
        delete syncState[local.uuid];
        result.deletedLocal++;
        continue;
      }
      // local was modified after tombstone -> resurrect (push)
      delete tombstones[local.uuid];
    }

    // push local note to remote
    upsertRemoteNote(soup, cfg, headers, local);
    syncState[local.uuid] = {
      lastSyncedModifiedAt: local.modified_date.toISOString(),
      lastSyncedContent: local.content ?? "",
    };
    result.pushed++;
  }

  saveTombstones(tombstones);
  saveSyncState(syncState);
  pruneTombstones(tombstones, new Set(remoteNotes.map((n) => n.id)));

  return result;
}

function findNoteIndex(list: Gio.ListStore<Note>, uuid: string): number {
  for (let i = 0; i < list.get_n_items(); i++) {
    const n = list.get_item(i) as Note | null;
    if (n?.uuid === uuid) return i;
  }
  return -1;
}

function fetchAllRemoteNotes(
  soup: Soup.Session,
  cfg: SupabaseConfig,
  headers: Record<string, string>,
): RemoteNote[] {
  const all: RemoteNote[] = [];
  const limit = 500;
  let offset = 0;
  while (true) {
    const url = `${cfg.url}/rest/v1/notes?select=*&order=modified_at.desc&limit=${limit}&offset=${offset}`;
    const { status, data, text } = httpJson(soup, "GET", url, {
      apikey: headers.apikey,
      Authorization: headers.Authorization,
    });
    if (status < 200 || status >= 300) {
      throw new SyncError(
        `Failed to fetch notes (${status}): ${text}`,
        status,
        text,
      );
    }
    const batch = (data as RemoteNote[]) || [];
    all.push(...batch);
    if (batch.length < limit) break;
    offset += limit;
  }
  return all;
}

function upsertRemoteNote(
  soup: Soup.Session,
  cfg: SupabaseConfig,
  headers: Record<string, string>,
  note: Note,
) {
  const url = `${cfg.url}/rest/v1/notes?on_conflict=id`;
  const payload = localToRemote(note);
  const { status, text } = httpJson(soup, "POST", url, {
    ...headers,
    Prefer: "resolution=merge-duplicates,return=representation",
  }, payload);

  if (status < 200 || status >= 300) {
    throw new SyncError(`Failed to upsert note ${note.uuid} (${status}): ${text}`, status, text);
  }
}

function deleteRemoteNote(
  soup: Soup.Session,
  cfg: SupabaseConfig,
  headers: Record<string, string>,
  id: string,
) {
  const url = `${cfg.url}/rest/v1/notes?id=eq.${encodeURIComponent(id)}`;
  const { status, text } = httpJson(soup, "DELETE", url, {
    apikey: headers.apikey,
    Authorization: headers.Authorization,
  });
  if (status < 200 || status >= 300) {
    throw new SyncError(`Failed to delete remote note ${id} (${status}): ${text}`, status, text);
  }
}
