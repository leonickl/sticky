import "./styles.css";
import { supabase, supabaseConfigured } from "./supabase";

const registrationEnabled = ((import.meta.env.VITE_REGISTRATION_ENABLED as string | undefined) ?? "true").toLowerCase() !== "false";
import {
  STYLES,
  STYLE_NAMES,
  formatDate,
  noteTitle,
  styleClass,
  type Note,
  type NoteStyle,
} from "./types";
import {
  getAllLocalNotes,
  getLocalNote,
  putLocalNote,
  putLocalNotes,
  makeConflictContent,
  hasConflictMarkers,
  type LocalNoteRecord,
} from "./offline";

type View = "loading" | "config" | "auth" | "app";

interface State {
  view: View;
  userId: string | null;
  userEmail: string | null;
  notes: Note[];
  selectedId: string | null;
  filter: string;
  authMode: "signin" | "signup";
  authError: string | null;
  authMessage: string | null;
  busy: boolean;
  status: string | null;
  page: "notes" | "trash";
  online: boolean;
}

const state: State = {
  view: "loading",
  userId: null,
  userEmail: null,
  notes: [],
  selectedId: null,
  filter: "",
  authMode: "signin",
  authError: null,
  authMessage: null,
  busy: false,
  status: null,
  page: "notes",
  online: navigator.onLine,
};

const app = document.getElementById("app")!;

function setState(patch: Partial<State>) {
  Object.assign(state, patch);
  render();
}

function setStatus(msg: string | null) {
  state.status = msg;
  render();
  if (msg) {
    window.setTimeout(() => {
      if (state.status === msg) {
        state.status = null;
        render();
      }
    }, 2200);
  }
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function uid(): string {
  return crypto.randomUUID();
}

function sortedNotes(): Note[] {
  const q = state.filter.trim().toLowerCase();
  return [...state.notes]
    .filter((n) => (state.page === "trash" ? !!n.deleted_at : !n.deleted_at))
    .filter((n) => !q || n.content.toLowerCase().includes(q))
    .sort((a, b) => +new Date(b.modified_at) - +new Date(a.modified_at));
}

function selectedNote(): Note | null {
  return state.notes.find((n) => n.id === state.selectedId) ?? null;
}

let notesChannel: ReturnType<typeof supabase.channel> | null = null;
let pendingSaveId: string | null = null;

function unsubscribeNotes() {
  if (notesChannel) {
    void supabase.removeChannel(notesChannel);
    notesChannel = null;
  }
}

async function subscribeNotes() {
  unsubscribeNotes();
  const { data } = await supabase.auth.getSession();
  const userId = data.session?.user?.id;
  if (!userId) return;

  notesChannel = supabase
    .channel("notes-live")
    .on(
      "postgres_changes",
      { event: "*", schema: "public", table: "notes", filter: `user_id=eq.${userId}` },
      (payload) => {
        const event = payload.eventType;
        if (event === "INSERT") {
          const note = payload.new as Note;
          if (!state.notes.some((n) => n.id === note.id)) {
            state.notes.unshift(note);
            render();
          }
        } else if (event === "UPDATE") {
          const note = payload.new as Note;
          const idx = state.notes.findIndex((n) => n.id === note.id);
          if (idx === -1) {
            state.notes.unshift(note);
            render();
            return;
          }
          // Don't clobber the note the user is actively editing.
          if (pendingSaveId === note.id || (state.selectedId === note.id && document.activeElement?.id === "editor")) {
            // Update metadata but keep local content if local is newer.
            const local = state.notes[idx];
            const localTime = Date.parse(local.modified_at);
            const remoteTime = Date.parse(note.modified_at);
            if (!Number.isNaN(remoteTime) && remoteTime > localTime + 1500) {
              state.notes[idx] = note;
              render();
            }
            return;
          }
          state.notes[idx] = note;
          // keep list sorted on next render
          render();
        } else if (event === "DELETE") {
          const old = payload.old as { id?: string };
          if (!old?.id) return;
          state.notes = state.notes.filter((n) => n.id !== old.id);
          if (state.selectedId === old.id) state.selectedId = null;
          render();
        }
      },
    )
    .subscribe((status) => {
      if (status === "SUBSCRIBED") {
        console.log("Realtime notes subscription active");
      }
    });
}

async function bootstrap() {
  if (!supabaseConfigured) {
    setState({ view: "config" });
    return;
  }

  window.addEventListener("online", () => { state.online = true; setStatus("Back online — syncing…"); void syncWithServer(); });
  window.addEventListener("offline", () => { state.online = false; setStatus("Offline — changes will be saved locally"); render(); });

  const { data } = await supabase.auth.getSession();
  const session = data.session;
  if (session?.user) {
    state.userId = session.user.id;
    state.userEmail = session.user.email ?? null;
    state.view = "app";
    render();
    await loadNotes();
    subscribeNotes();
  } else {
    // If offline and we have no session, we can't show user data safely.
    setState({ view: "auth" });
  }

  supabase.auth.onAuthStateChange(async (_event, session) => {
    const user = session?.user ?? null;
    state.userId = user?.id ?? null;
    state.userEmail = user?.email ?? null;
    if (user) {
      state.view = "app";
      render();
      await loadNotes();
      subscribeNotes();
    } else {
      unsubscribeNotes();
      state.notes = [];
      state.selectedId = null;
      setState({ view: "auth" });
    }
  });

  // periodic sync
  window.setInterval(() => { void syncWithServer(); }, 20000);
}

async function loadLocalNotes() {
  if (!state.userId) return;
  const records = await getAllLocalNotes(state.userId);
  state.notes = records.map((r) => r.note).sort((a, b) => +new Date(b.modified_at) - +new Date(a.modified_at));
  if (state.selectedId && !state.notes.some((n) => n.id === state.selectedId)) {
    state.selectedId = null;
  }
}

async function saveLocalNote(note: Note, opts?: { dirty?: boolean; lastSyncedModifiedAt?: string | null; lastSyncedContent?: string | null }) {
  if (!state.userId) return;
  const existing = await getLocalNote(note.id);
  const record: LocalNoteRecord = {
    id: note.id,
    userId: state.userId,
    note,
    dirty: opts?.dirty ?? existing?.dirty ?? false,
    lastSyncedModifiedAt: opts?.lastSyncedModifiedAt !== undefined ? opts.lastSyncedModifiedAt : (existing?.lastSyncedModifiedAt ?? null),
    lastSyncedContent: opts?.lastSyncedContent !== undefined ? opts.lastSyncedContent : (existing?.lastSyncedContent ?? null),
  };
  await putLocalNote(record);
}

async function markDirtyAndSave(note: Note) {
  const existing = await getLocalNote(note.id);
  await saveLocalNote(note, {
    dirty: true,
    lastSyncedModifiedAt: existing?.lastSyncedModifiedAt ?? null,
    lastSyncedContent: existing?.lastSyncedContent ?? null,
  });
}

function mergeConflict(localContent: string, remoteContent: string): string {
  if (localContent === remoteContent) return localContent;
  if (hasConflictMarkers(localContent)) return localContent;
  return makeConflictContent(localContent, remoteContent);
}

let syncing = false;

async function syncWithServer() {
  if (!state.userId || !state.online || syncing) return;
  syncing = true;
  state.busy = true;
  render();
  try {
    const localRecords = await getAllLocalNotes(state.userId);
    const localById = new Map(localRecords.map((r) => [r.id, r]));

    // Push dirty notes first (never lose local edits).
    for (const rec of localRecords) {
      if (!rec.dirty) continue;
      const note = rec.note;
      const payload = {
        id: note.id,
        content: note.content,
        style: note.style,
        tags: note.tags,
        modified_at: note.modified_at,
        width: note.width,
        height: note.height,
        is_open: note.is_open,
        version: note.version,
        deleted_at: note.deleted_at ?? null,
      };
      const { data, error } = await supabase
        .from("notes")
        .upsert(payload, { onConflict: "id" })
        .select()
        .single();
      if (!error && data) {
        const saved = data as Note;
        // If server accepted, mark clean only if local hasn't changed since we sent.
        const current = await getLocalNote(note.id);
        if (current && current.dirty && current.note.modified_at === note.modified_at && current.note.content === note.content && current.note.deleted_at === note.deleted_at) {
          await putLocalNote({
            ...current,
            note: saved,
            dirty: false,
            lastSyncedModifiedAt: saved.modified_at,
            lastSyncedContent: saved.content,
          });
          localById.set(note.id, { ...current, note: saved, dirty: false, lastSyncedModifiedAt: saved.modified_at, lastSyncedContent: saved.content });
        }
      }
      // on error keep dirty
    }

    // Pull remote notes.
    const { data, error } = await supabase.from("notes").select("*").order("modified_at", { ascending: false });
    if (error) throw error;
    const remoteNotes = (data as Note[]) || [];
    const remoteById = new Map(remoteNotes.map((n) => [n.id, n]));

    for (const remote of remoteNotes) {
      const local = localById.get(remote.id);
      if (!local) {
        const rec: LocalNoteRecord = {
          id: remote.id,
          userId: state.userId,
          note: remote,
          dirty: false,
          lastSyncedModifiedAt: remote.modified_at,
          lastSyncedContent: remote.content,
        };
        await putLocalNote(rec);
        localById.set(remote.id, rec);
        continue;
      }

      if (local.dirty) {
        // Local has unsynced changes. If remote also changed, merge safely.
        const remoteChanged = !local.lastSyncedModifiedAt || remote.modified_at !== local.lastSyncedModifiedAt || remote.content !== (local.lastSyncedContent ?? "");
        const localChanged = local.note.content !== (local.lastSyncedContent ?? "") || local.note.deleted_at !== (remote.deleted_at ?? null) || local.note.modified_at !== local.lastSyncedModifiedAt;
        if (remoteChanged && localChanged && remote.content !== local.note.content) {
          const merged = mergeConflict(local.note.content, remote.content);
          const mergedNote: Note = { ...local.note, content: merged, modified_at: new Date().toISOString() };
          await putLocalNote({ ...local, note: mergedNote, dirty: true, lastSyncedModifiedAt: remote.modified_at, lastSyncedContent: remote.content });
          localById.set(remote.id, { ...local, note: mergedNote, dirty: true, lastSyncedModifiedAt: remote.modified_at, lastSyncedContent: remote.content });
        } else if (remoteChanged && !localChanged) {
          await putLocalNote({ ...local, note: remote, dirty: false, lastSyncedModifiedAt: remote.modified_at, lastSyncedContent: remote.content });
          localById.set(remote.id, { ...local, note: remote, dirty: false, lastSyncedModifiedAt: remote.modified_at, lastSyncedContent: remote.content });
        }
        // if local changed only, keep dirty (will be pushed next round)
        continue;
      }

      // Local clean: accept remote if newer/different.
      if (remote.modified_at !== local.note.modified_at || remote.content !== local.note.content || remote.deleted_at !== local.note.deleted_at) {
        await putLocalNote({ ...local, note: remote, dirty: false, lastSyncedModifiedAt: remote.modified_at, lastSyncedContent: remote.content });
        localById.set(remote.id, { ...local, note: remote, dirty: false, lastSyncedModifiedAt: remote.modified_at, lastSyncedContent: remote.content });
      } else {
        // keep synced metadata fresh
        if (local.lastSyncedModifiedAt !== remote.modified_at) {
          await putLocalNote({ ...local, lastSyncedModifiedAt: remote.modified_at, lastSyncedContent: remote.content });
        }
      }
    }

    // Remote missing notes: if local is clean and was synced before, it was deleted on server? keep local (no data loss).
    // If local dirty/new, push happened above.
    for (const [id, local] of localById) {
      if (remoteById.has(id)) continue;
      if (local.dirty) {
        // try push again later; keep
      } else {
        // Keep local copy to avoid data loss; mark dirty so it gets pushed back.
        await putLocalNote({ ...local, dirty: true });
      }
    }

    await loadLocalNotes();
    render();
  } catch (e: any) {
    console.warn("Sync failed", e);
    setStatus(state.online ? `Sync failed: ${e?.message || e}` : "Offline — changes saved locally");
  } finally {
    syncing = false;
    state.busy = false;
    render();
  }
}

async function loadNotes() {
  await loadLocalNotes();
  render();
  void syncWithServer();
}

async function signIn(email: string, password: string) {
  setState({ busy: true, authError: null, authMessage: null });
  const { error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) {
    setState({ busy: false, authError: error.message });
  } else {
    setState({ busy: false });
  }
}

async function signUp(email: string, password: string) {
  if (!registrationEnabled) {
    setState({ authError: "Registration is disabled.", authMode: "signin" });
    return;
  }
  setState({ busy: true, authError: null, authMessage: null });
  const { data, error } = await supabase.auth.signUp({ email, password });
  if (error) {
    setState({ busy: false, authError: error.message });
    return;
  }
  if (data.session) {
    setState({ busy: false });
  } else {
    setState({
      busy: false,
      authMessage:
        "Account created. Check your email to confirm, then sign in.",
      authMode: "signin",
    });
  }
}

async function signOut() {
  await supabase.auth.signOut();
}

async function createNote() {
  if (!state.userId) return;
  const now = new Date().toISOString();
  const note: Note = {
    id: uid(),
    user_id: state.userId,
    content: "",
    style: 1,
    tags: [],
    modified_at: now,
    width: 300,
    height: 500,
    is_open: false,
    version: 1,
    deleted_at: null,
  };
  state.notes.unshift(note);
  state.selectedId = note.id;
  await markDirtyAndSave(note);
  render();
  void syncWithServer();
  // focus editor
  const ta = document.querySelector<HTMLTextAreaElement>("#editor");
  ta?.focus();
}

async function updateNote(id: string, patch: Partial<Note>) {
  const idx = state.notes.findIndex((n) => n.id === id);
  if (idx === -1) return;
  const updated: Note = {
    ...state.notes[idx],
    ...patch,
    modified_at: new Date().toISOString(),
  };
  state.notes[idx] = updated;
  await markDirtyAndSave(updated);
  render();
  void syncWithServer();
}

async function deleteNote(id: string) {
  const note = state.notes.find((n) => n.id === id);
  const label = note ? noteTitle(note.content) : "this note";
  if (!confirm(`Move "${label}" to the wastebasket?`)) return;
  const now = new Date().toISOString();
  const updated = state.notes.map((n) => n.id === id ? { ...n, deleted_at: now, modified_at: now, is_open: false } : n);
  state.notes = updated;
  if (state.selectedId === id) state.selectedId = null;
  const noteUpdated = state.notes.find((n) => n.id === id);
  if (noteUpdated) await markDirtyAndSave(noteUpdated);
  render();
  void syncWithServer();
}

async function restoreNote(id: string) {
  const now = new Date().toISOString();
  state.notes = state.notes.map((n) => n.id === id ? { ...n, deleted_at: null, modified_at: now } : n);
  if (state.selectedId === id) state.selectedId = null;
  const noteUpdated = state.notes.find((n) => n.id === id);
  if (noteUpdated) await markDirtyAndSave(noteUpdated);
  render();
  void syncWithServer();
}

function render() {
  if (state.view === "loading") {
    app.innerHTML = shell(`<div class="center muted">Loading…</div>`);
    return;
  }
  if (state.view === "config") {
    app.innerHTML = shell(`
      <div class="auth-wrap">
        <div class="panel auth-card">
          <div class="brand-mark">📝</div>
          <h1>Sticky Notes</h1>
          <p class="muted">Connect this web app to your Supabase project to view your notes online and on mobile.</p>
          <div class="config-block">
            <p><strong>1.</strong> Copy <code>web/.env.example</code> to <code>web/.env</code></p>
            <p><strong>2.</strong> Set your Supabase URL and anon key</p>
            <p><strong>3.</strong> Run the SQL migration in <code>supabase/migrations/</code></p>
          </div>
          <p class="muted small">See <code>supabase/README.md</code> for full setup instructions.</p>
        </div>
      </div>
    `);
    return;
  }
  if (state.view === "auth") {
    app.innerHTML = shell(authView());
    wireAuth();
    return;
  }
  app.innerHTML = shell(appView());
  wireApp();
}

function shell(inner: string): string {
  return `
    <div class="page">
      <header class="topbar">
        <div class="brand">
          <span class="brand-icon">📝</span>
          <span class="brand-name">Sticky Notes</span>
        </div>
        <div class="topbar-right">
          ${state.userEmail ? `<span class="user-email">${escapeHtml(state.userEmail)}</span>
          <button class="btn btn-ghost btn-small" id="signout-btn" type="button">Sign out</button>` : `<span class="muted small">Online</span>`}
        </div>
      </header>
      ${state.status ? `<div class="status-toast">${escapeHtml(state.status)}</div>` : ""}
      <main class="main">${inner}</main>
      <footer class="footer">
        <span>Sticky Notes web — synced with Supabase</span>
        <span class="muted">Works on desktop & mobile</span>
      </footer>
    </div>
  `;
}

function authView(): string {
  const canRegister = registrationEnabled;
  const isSignin = state.authMode === "signin" || !canRegister;
  return `
    <div class="auth-wrap">
      <div class="panel auth-card">
        <div class="brand-mark">📝</div>
        <h1>${isSignin ? "Welcome back" : "Create an account"}</h1>
        <p class="muted">${isSignin ? "Sign in to see your sticky notes on any device." : "Sign up to sync your sticky notes across desktop, web, and mobile."}</p>
        ${state.authError ? `<div class="alert alert-error">${escapeHtml(state.authError)}</div>` : ""}
        ${state.authMessage ? `<div class="alert alert-ok">${escapeHtml(state.authMessage)}</div>` : ""}
        <form id="auth-form" class="form">
          <label class="field">
            <span>Email</span>
            <input class="input" type="email" name="email" required autocomplete="email" placeholder="you@example.com" />
          </label>
          <label class="field">
            <span>Password</span>
            <input class="input" type="password" name="password" required autocomplete="${isSignin ? "current-password" : "new-password"}" placeholder="••••••••" minlength="6" />
          </label>
          <button class="btn btn-primary btn-full" type="submit" ${state.busy ? "disabled" : ""}>
            ${state.busy ? "Please wait…" : isSignin ? "Sign in" : "Sign up"}
          </button>
        </form>
        ${canRegister ? `<p class="auth-switch muted small">
          ${isSignin ? "No account?" : "Already have an account?"}
          <button class="link-btn" id="toggle-auth" type="button">${isSignin ? "Sign up" : "Sign in"}</button>
        </p>` : `<p class="auth-switch muted small">Registration is disabled.</p>`}
      </div>
    </div>
  `;
}

function wireAuth() {
  document.getElementById("toggle-auth")?.addEventListener("click", () => {
    if (!registrationEnabled) return;
    setState({
      authMode: state.authMode === "signin" ? "signup" : "signin",
      authError: null,
      authMessage: null,
    });
  });
  const form = document.getElementById("auth-form") as HTMLFormElement | null;
  form?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const email = String(fd.get("email") || "").trim();
    const password = String(fd.get("password") || "");
    const wantsSignup = state.authMode === "signup" && registrationEnabled;
    if (wantsSignup) await signUp(email, password);
    else await signIn(email, password);
  });
}

function escapeAttr(s: string): string {
  return escapeHtml(s).replaceAll("'", "&#39;");
}

function renderContentHtml(content: string): string {
  const lines = content.split("\n");
  return lines.map((line, idx) => {
    const m = line.match(/^(\s*)([-+*])\s\[([ xX])\](\s?)(.*)$/);
    if (m) {
      const checked = m[3].toLowerCase() === "x";
      const label = escapeHtml(m[5] ?? "");
      return `<label class="checkline"><input type="checkbox" data-checkline="${idx}" ${checked ? "checked" : ""} ${state.page === "trash" ? "disabled" : ""} /> <span>${label || '<span class="muted">…</span>'}</span></label>`;
    }
    return `<div class="textline">${escapeHtml(line) || "&nbsp;"}</div>`;
  }).join("");
}

async function toggleCheckboxInNote(id: string, lineIndex: number) {
  if (state.page === "trash") return;
  const note = state.notes.find((n) => n.id === id);
  if (!note) return;
  const lines = note.content.split("\n");
  const line = lines[lineIndex] ?? "";
  const m = line.match(/^(\s*[-+*]\s)\[([ xX])\](\s?)(.*)$/);
  if (!m) return;
  const checked = m[2].toLowerCase() === "x";
  lines[lineIndex] = `${m[1]}[${checked ? " " : "x"}]${m[3]}${m[4]}`;
  const updated = { ...note, content: lines.join("\n"), modified_at: new Date().toISOString() };
  state.notes = state.notes.map((n) => n.id === id ? updated : n);
  await markDirtyAndSave(updated);
  render();
  void syncWithServer();
}

function appView(): string {
  const notes = sortedNotes();
  const sel = selectedNote();
  const isTrash = state.page === "trash";
  const isMobile = window.innerWidth <= 900;

  const editor = sel
    ? `
      <div class="editor panel style-${styleClass(sel.style)}">
        <div class="editor-header">
          <div class="editor-title-wrap">
            <div class="editor-label">${isTrash ? "Wastebasket (read-only)" : "Editing"}</div>
            <div class="editor-title">${escapeHtml(noteTitle(sel.content))}</div>
          </div>
          <div class="editor-actions">
            <button class="btn btn-ghost btn-small" id="close-editor" type="button">Close</button>
            ${isTrash
              ? `<button class="btn btn-primary btn-small" id="restore-note" type="button">Restore</button>`
              : `<button class="btn btn-danger btn-small" id="delete-note" type="button">Delete</button>`}
          </div>
        </div>
        ${isTrash ? "" : `<div class="style-picker" aria-label="Note style">
          ${STYLES.map((s) => {
            const name = STYLE_NAMES[s];
            const cls = styleClass(s);
            const on = sel.style === s ? "selected" : "";
            return `<button class="style-dot style-dot-${cls} ${on}" data-style="${s}" type="button" title="${name}" aria-label="${name}" aria-pressed="${sel.style === s}"></button>`;
          }).join("")}
          <span class="style-name muted small">${STYLE_NAMES[sel.style]}</span>
        </div>`}
        ${/^(\s*[-+*]\s\[[ xX]\])/m.test(sel.content) ? `<div class="checklist" aria-label="Checklist">${renderContentHtml(sel.content)}</div>` : ""}
        <textarea class="editor-input" id="editor" placeholder="Write your note…" spellcheck="false" ${isTrash ? "readonly" : ""}>${escapeHtml(sel.content)}</textarea>
        <div class="editor-meta muted small">
          <span>${isTrash ? `Deleted ${escapeHtml(formatDate(sel.deleted_at || sel.modified_at))}` : `Last modified ${escapeHtml(formatDate(sel.modified_at))}`}</span>
          <span class="sync-hint">${isTrash ? "In wastebasket" : "Saved to Supabase"}</span>
        </div>
      </div>
    `
    : `
      <div class="editor panel editor-placeholder">
        <div class="placeholder-inner">
          <div class="placeholder-icon">${isTrash ? "🗑️" : "✍️"}</div>
          <h3>${isTrash ? "Wastebasket" : "Pick a note to edit"}</h3>
          <p class="muted">${isTrash ? "Deleted notes appear here. This view is read-only." : "Select a note from the list, or create a new one. Your changes sync to Supabase so you can see them on your desktop app and phone."}</p>
          ${isTrash ? `<button class="btn btn-ghost" id="back-notes-2" type="button">Back to notes</button>` : `<button class="btn btn-primary" id="placeholder-create" type="button">New note</button>`}
        </div>
      </div>
    `;

  const list = notes.length
    ? `<div class="notes-grid">
        ${notes
          .map((n) => {
            const active = n.id === state.selectedId ? "active" : "";
            const preview = escapeHtml(n.content.trim().slice(0, 140) || "Empty note");
            const card = `
              <button class="note-card style-${styleClass(n.style)} ${active}" data-select="${escapeAttr(n.id)}" type="button">
                <div class="note-card-top">
                  <span class="note-card-title">${escapeHtml(noteTitle(n.content))}</span>
                  <span class="note-card-date">${escapeHtml(formatDate(isTrash ? (n.deleted_at || n.modified_at) : n.modified_at))}</span>
                </div>
                <p class="note-card-preview">${preview}</p>
              </button>`;
            if (isMobile && sel && n.id === sel.id) {
              return `<div class="inline-editor">${editor}</div>`;
            }
            return card;
          })
          .join("")}
      </div>`
    : `<div class="empty">
        <div class="empty-icon">${isTrash ? "🗑️" : "🗒️"}</div>
        <h3>${state.filter ? "No matching notes" : (isTrash ? "Wastebasket is empty" : "No notes yet")}</h3>
        <p class="muted">${state.filter ? "Try a different search." : (isTrash ? "Deleted notes will appear here." : "Create your first sticky note and it will sync across your devices.")}</p>
        ${(!state.filter && !isTrash) ? `<button class="btn btn-primary" id="empty-create" type="button">New note</button>` : ""}
        ${(isTrash) ? `<button class="btn btn-ghost" id="back-notes-3" type="button">Back to notes</button>` : ""}
      </div>`;

  return `
    <div class="toolbar">
      <div class="toolbar-left">
        <h2 class="section-title">${isTrash ? "Wastebasket" : "Your notes"}</h2>
        <span class="count-pill">${notes.length}</span>
      </div>
      <div class="toolbar-right">
        <input class="input search-input" id="search" type="search" placeholder="Search ${isTrash ? "wastebasket" : "notes"}…" value="${escapeHtml(state.filter)}" />
        ${isTrash
          ? `<button class="btn btn-ghost" id="back-notes" type="button">← Back to notes</button>`
          : `<button class="btn btn-ghost" id="open-trash" type="button">Wastebasket</button>
             <button class="btn btn-primary" id="new-note" type="button">+ New note</button>`}
      </div>
    </div>
    <div class="workspace ${sel ? "has-editor" : ""}">
      <section class="notes-pane">
        <div class="pane-head">
          <span class="muted small">${state.busy ? "Syncing…" : "All notes"}</span>
          <button class="btn btn-ghost btn-small" id="refresh-btn" type="button">Refresh</button>
        </div>
        ${list}
      </section>
      ${isMobile ? "" : `<section class="editor-pane">
        ${editor}
      </section>`}
    </div>
  `;
}

let saveTimer: number | null = null;

function wireApp() {
  document.getElementById("signout-btn")?.addEventListener("click", () => void signOut());
  document.getElementById("new-note")?.addEventListener("click", () => void createNote());
  document.getElementById("empty-create")?.addEventListener("click", () => void createNote());
  document.getElementById("placeholder-create")?.addEventListener("click", () => void createNote());
  document.getElementById("refresh-btn")?.addEventListener("click", () => void loadNotes());
  document.getElementById("open-trash")?.addEventListener("click", () => { state.page = "trash"; state.selectedId = null; state.filter = ""; render(); });
  document.getElementById("back-notes")?.addEventListener("click", () => { state.page = "notes"; state.selectedId = null; state.filter = ""; render(); });
  document.getElementById("back-notes-2")?.addEventListener("click", () => { state.page = "notes"; state.selectedId = null; state.filter = ""; render(); });
  document.getElementById("back-notes-3")?.addEventListener("click", () => { state.page = "notes"; state.selectedId = null; state.filter = ""; render(); });
  document.getElementById("close-editor")?.addEventListener("click", () => {
    state.selectedId = null;
    render();
  });

  const search = document.getElementById("search") as HTMLInputElement | null;
  search?.addEventListener("input", () => {
    state.filter = search.value;
    // re-render list but keep search focus/value
    const selId = state.selectedId;
    render();
    const s = document.getElementById("search") as HTMLInputElement | null;
    if (s) {
      s.focus();
      s.setSelectionRange(s.value.length, s.value.length);
    }
    // preserve selection
    state.selectedId = selId;
  });

  document.querySelectorAll<HTMLElement>("[data-select]").forEach((el) => {
    el.addEventListener("click", () => {
      const id = el.getAttribute("data-select");
      if (!id) return;
      state.selectedId = id;
      render();
      if (window.innerWidth <= 900) {
        document.querySelector(".inline-editor")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    });
  });

  const del = document.getElementById("delete-note");
  del?.addEventListener("click", () => {
    if (state.selectedId) void deleteNote(state.selectedId);
  });

  const restore = document.getElementById("restore-note");
  restore?.addEventListener("click", () => {
    if (state.selectedId) void restoreNote(state.selectedId);
  });

  document.querySelectorAll<HTMLInputElement>("[data-checkline]").forEach((el) => {
    el.addEventListener("change", () => {
      if (!state.selectedId) return;
      const idx = Number(el.getAttribute("data-checkline"));
      if (Number.isNaN(idx)) return;
      void toggleCheckboxInNote(state.selectedId, idx);
    });
  });

  document.querySelectorAll<HTMLElement>("[data-style]").forEach((el) => {
    el.addEventListener("click", () => {
      if (!state.selectedId) return;
      const style = Number(el.getAttribute("data-style")) as NoteStyle;
      void updateNote(state.selectedId, { style });
    });
  });

  const editor = document.getElementById("editor") as HTMLTextAreaElement | null;
  if (editor && state.selectedId && state.page !== "trash") {
    const id = state.selectedId;
    editor.addEventListener("input", () => {
      const idx = state.notes.findIndex((n) => n.id === id);
      if (idx === -1) return;
      // update local content without re-rendering (keeps cursor)
      state.notes[idx] = {
        ...state.notes[idx],
        content: editor.value,
        modified_at: new Date().toISOString(),
      };
      // update title/meta in place
      const titleEl = document.querySelector(".editor-title");
      if (titleEl) titleEl.textContent = noteTitle(editor.value);
      const cardTitle = document.querySelector(`[data-select="${CSS.escape(id)}"] .note-card-title`);
      if (cardTitle) cardTitle.textContent = noteTitle(editor.value);
      const cardPreview = document.querySelector(`[data-select="${CSS.escape(id)}"] .note-card-preview`);
      if (cardPreview) cardPreview.textContent = editor.value.trim().slice(0, 140) || "Empty note";

      if (saveTimer) window.clearTimeout(saveTimer);
      saveTimer = window.setTimeout(() => {
        void persistContent(id);
      }, 500);
    });
  }
}

async function persistContent(id: string) {
  const note = state.notes.find((n) => n.id === id);
  if (!note) return;
  pendingSaveId = id;
  try {
    await markDirtyAndSave(note);
    void syncWithServer();
  } finally {
    if (pendingSaveId === id) pendingSaveId = null;
  }
}

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/sw.js").catch((e) => console.warn("SW registration failed", e));
  });
}

bootstrap().catch((err) => {
  console.error(err);
  setStatus(String(err));
});
