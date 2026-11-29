import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Bubble, BubbleBody, ErrorState, PanelHeader } from "../../components";
import { toHbtError } from "../../lib/ipc";
import type { HbtError } from "../../lib/types";
import { onCapabilitiesChanged, useCapabilities } from "../../lib/useCapabilities";
import { parseBootMode } from "../../workspace/popout";
import { settingsIpc, type KeyName, type KeyStatus, type Settings } from "./settingsIpc";
import {
  checkKeyValue,
  contactPatch,
  createLatestGate,
  keyRows,
  type KeyRow,
} from "./settingsModel";
import "./Settings.css";

export type Load<T> =
  { status: "loading" } | { status: "ok"; data: T } | { status: "error"; error: HbtError };

/** The key and settings commands are main-window only, so a pop-out shows them read-only. */
function inPopout(): boolean {
  return typeof window !== "undefined" && parseBootMode(window.location.search).mode === "popout";
}

type PendingKey = KeyName | "edgar";

function useKeyStatuses() {
  const [keys, setKeys] = useState<Load<KeyStatus[]>>({ status: "loading" });
  const [liveError, setLiveError] = useState<HbtError | null>(null);
  const gate = useRef(createLatestGate());
  const mounted = useRef(true);

  /** Applies a key_status-shaped result unless a newer one has already been applied. */
  const track = useCallback((request: Promise<KeyStatus[]>): Promise<void> => {
    const id = gate.current.begin();
    return request.then((data) => {
      if (mounted.current && gate.current.accept(id)) setKeys({ status: "ok", data });
    });
  }, []);

  const refetch = useCallback(() => {
    track(settingsIpc.keyStatus()).catch((err: unknown) => {
      if (mounted.current) setKeys({ status: "error", error: toHbtError(err) });
    });
  }, [track]);

  useEffect(() => {
    mounted.current = true;
    const stop = onCapabilitiesChanged(refetch, {
      onReady: refetch,
      onError: (error) => {
        setLiveError(error);
        refetch();
      },
    });
    return () => {
      mounted.current = false;
      stop();
    };
  }, [refetch]);

  return { keys, liveError, refetch, track, mounted };
}

function useSettings() {
  const [settings, setSettings] = useState<Load<Settings>>({ status: "loading" });
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let active = true;
    settingsIpc.getSettings().then(
      (data) => {
        if (active) setSettings({ status: "ok", data });
      },
      (err: unknown) => {
        if (active) setSettings({ status: "error", error: toHbtError(err) });
      },
    );
    return () => {
      active = false;
    };
  }, [nonce]);

  const retry = useCallback(() => {
    setSettings({ status: "loading" });
    setNonce((n) => n + 1);
  }, []);

  return { settings, setSettings, retry };
}

// No params to read, so no props: a zero-argument component still fits PanelDef.component.
export function SettingsPanel() {
  const readOnly = inPopout();
  const capabilities = useCapabilities();
  const { keys, liveError, refetch, track, mounted } = useKeyStatuses();
  const { settings, setSettings, retry } = useSettings();
  const [pending, setPending] = useState<ReadonlySet<PendingKey>>(new Set());
  const [rowErrors, setRowErrors] = useState<Partial<Record<KeyName, HbtError>>>({});
  const [edgarError, setEdgarError] = useState<HbtError | null>(null);
  const [helpError, setHelpError] = useState<HbtError | null>(null);

  const setBusy = (key: PendingKey, busy: boolean) =>
    setPending((prev) => {
      const next = new Set(prev);
      if (busy) next.add(key);
      else next.delete(key);
      return next;
    });
  const setRowError = (name: KeyName, error: HbtError | null) =>
    setRowErrors((prev) => ({ ...prev, [name]: error ?? undefined }));

  const runKeyCommand = (name: KeyName, request: () => Promise<KeyStatus[]>) => {
    setBusy(name, true);
    setRowError(name, null);
    track(request())
      .catch((err: unknown) => {
        if (mounted.current) setRowError(name, toHbtError(err));
      })
      .finally(() => {
        if (mounted.current) setBusy(name, false);
      });
  };

  const onSaveKey = (name: KeyName, raw: string) => {
    const check = checkKeyValue(raw);
    if (!check.ok) {
      setRowError(name, check.error);
      return;
    }
    runKeyCommand(name, () => settingsIpc.setApiKey(name, check.value));
  };

  const onRemoveKey = (name: KeyName) => runKeyCommand(name, () => settingsIpc.deleteApiKey(name));

  const onHelp = (url: string) => {
    setHelpError(null);
    openUrl(url).catch((err: unknown) => {
      if (mounted.current) setHelpError(toHbtError(err));
    });
  };

  const onSaveContact = (draft: string) => {
    const result = contactPatch(draft);
    if (!result.ok) {
      setEdgarError(result.error);
      return;
    }
    setEdgarError(null);
    setBusy("edgar", true);
    settingsIpc
      .updateSettings(result.patch)
      .then(
        (data) => {
          if (mounted.current) setSettings({ status: "ok", data });
        },
        (err: unknown) => {
          if (mounted.current) setEdgarError(toHbtError(err));
        },
      )
      .finally(() => {
        if (mounted.current) setBusy("edgar", false);
      });
  };

  const rows: Load<KeyRow[]> =
    keys.status === "ok"
      ? {
          status: "ok",
          data: keyRows(keys.data, capabilities.status === "ok" ? capabilities.data : undefined),
        }
      : keys;

  return (
    <SettingsView
      readOnly={readOnly}
      keys={rows}
      settings={settings}
      pending={pending}
      rowErrors={rowErrors}
      edgarError={edgarError}
      notice={helpError ?? liveError}
      onRetryKeys={refetch}
      onRetrySettings={retry}
      onSaveKey={onSaveKey}
      onRemoveKey={onRemoveKey}
      onHelp={onHelp}
      onSaveContact={onSaveContact}
    />
  );
}

export interface SettingsViewProps {
  readOnly: boolean;
  keys: Load<KeyRow[]>;
  settings: Load<Settings>;
  pending: ReadonlySet<PendingKey>;
  rowErrors: Partial<Record<KeyName, HbtError>>;
  edgarError: HbtError | null;
  /** A panel-wide problem that doesn't block the sections (help link, live updates). */
  notice: HbtError | null;
  onRetryKeys: () => void;
  onRetrySettings: () => void;
  onSaveKey: (name: KeyName, value: string) => void;
  onRemoveKey: (name: KeyName) => void;
  onHelp: (url: string) => void;
  onSaveContact: (draft: string) => void;
}

/** Everything the panel renders, driven by props so each state renders testably. */
export function SettingsView(props: SettingsViewProps) {
  const { readOnly, keys, settings, notice } = props;
  return (
    <Bubble aria-label="Settings" className="hbt-settings">
      <PanelHeader title="Settings" mnemonic="SET" />
      <BubbleBody className="hbt-settings__body">
        {readOnly && (
          <p className="hbt-settings__note" role="note">
            Open Settings in the main window to change keys.
          </p>
        )}
        {notice && <ErrorState className="hbt-settings__inline-error" error={notice} />}

        <section className="hbt-settings__section" aria-labelledby="hbt-settings-keys">
          <h3 id="hbt-settings-keys" className="hbt-settings__heading">
            API keys
          </h3>
          <p className="hbt-settings__hint">
            Optional free-tier keys that unlock more providers. Keys are stored in your OS keychain
            and never leave the app.
          </p>
          <SectionBody load={keys} onRetry={props.onRetryKeys} what="key status">
            {(rows) =>
              rows.length === 0 ? (
                <p className="hbt-settings__hint">This build has no providers that take a key.</p>
              ) : (
                <ul className="hbt-settings__keys">
                  {rows.map((row) => (
                    <KeyRowView
                      key={row.name}
                      row={row}
                      readOnly={readOnly}
                      busy={props.pending.has(row.name)}
                      error={props.rowErrors[row.name] ?? null}
                      onSave={props.onSaveKey}
                      onRemove={props.onRemoveKey}
                      onHelp={props.onHelp}
                    />
                  ))}
                </ul>
              )
            }
          </SectionBody>
        </section>

        <section className="hbt-settings__section" aria-labelledby="hbt-settings-edgar">
          <h3 id="hbt-settings-edgar" className="hbt-settings__heading">
            SEC EDGAR contact
          </h3>
          <p className="hbt-settings__hint">
            SEC requires every EDGAR request to name a contact email in its User-Agent. It is stored
            locally in the app's settings and is not treated as a secret.
          </p>
          <SectionBody load={settings} onRetry={props.onRetrySettings} what="settings">
            {(data) => (
              <EdgarContact
                // Keyed by the saved value so the draft resets after a save or clear.
                key={data.edgar_contact ?? ""}
                saved={data.edgar_contact}
                readOnly={readOnly}
                busy={props.pending.has("edgar")}
                error={props.edgarError}
                onSave={props.onSaveContact}
              />
            )}
          </SectionBody>
        </section>
      </BubbleBody>
    </Bubble>
  );
}

function SectionBody<T>({
  load,
  onRetry,
  what,
  children,
}: {
  load: Load<T>;
  onRetry: () => void;
  what: string;
  children: (data: T) => React.ReactNode;
}) {
  if (load.status === "error") {
    return (
      <ErrorState
        className="hbt-settings__inline-error"
        error={{ ...load.error, message: `Could not load ${what}: ${load.error.message}` }}
        onRetry={onRetry}
      />
    );
  }
  if (load.status === "loading") {
    return (
      <p className="hbt-settings__hint" role="status" aria-busy="true">
        Loading {what}…
      </p>
    );
  }
  return <>{children(load.data)}</>;
}

export interface KeyRowViewProps {
  row: KeyRow;
  readOnly: boolean;
  busy: boolean;
  error: HbtError | null;
  onSave: (name: KeyName, value: string) => void;
  onRemove: (name: KeyName) => void;
  onHelp: (url: string) => void;
}

export function KeyRowView({
  row,
  readOnly,
  busy,
  error,
  onSave,
  onRemove,
  onHelp,
}: KeyRowViewProps) {
  const inputId = `hbt-settings-key-${row.name}`;

  // The input is uncontrolled so the key never sits in React state: it's read once here,
  // the field is cleared immediately, and the value only travels on to the command.
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const input = form.elements.namedItem("value");
    if (!(input instanceof HTMLInputElement)) return;
    const value = input.value;
    form.reset();
    onSave(row.name, value);
  };

  return (
    <li className="hbt-settings__key" data-present={row.present}>
      <div className="hbt-settings__key-head">
        <label className="hbt-settings__key-label" htmlFor={readOnly ? undefined : inputId}>
          {row.label}
        </label>
        <span className="hbt-settings__status" data-present={row.present}>
          {row.statusText}
        </span>
        {row.helpUrl && (
          <a
            className="hbt-settings__help"
            href={row.helpUrl}
            rel="noreferrer"
            onClick={(e) => {
              e.preventDefault();
              if (row.helpUrl) onHelp(row.helpUrl);
            }}
          >
            Get a key
          </a>
        )}
      </div>
      {row.unlocks.length > 0 && (
        <p className="hbt-settings__unlocks">Unlocks: {row.unlocks.join(", ")}</p>
      )}
      {!readOnly && (
        <form className="hbt-settings__form" onSubmit={submit}>
          <input
            id={inputId}
            className="hbt-settings__input"
            name="value"
            type="password"
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            placeholder={row.present ? "Paste a new key to replace it" : "Paste key"}
            disabled={busy}
          />
          <button type="submit" className="hbt-settings__button" disabled={busy}>
            Save
          </button>
          {row.present && (
            <button
              type="button"
              className="hbt-settings__button hbt-settings__button--quiet"
              disabled={busy}
              onClick={() => onRemove(row.name)}
            >
              Remove
            </button>
          )}
        </form>
      )}
      {error && <ErrorState className="hbt-settings__inline-error" error={error} />}
    </li>
  );
}

export interface EdgarContactProps {
  saved: string | null;
  readOnly: boolean;
  busy: boolean;
  error: HbtError | null;
  onSave: (draft: string) => void;
}

export function EdgarContact({ saved, readOnly, busy, error, onSave }: EdgarContactProps) {
  const [draft, setDraft] = useState(saved ?? "");

  return (
    <div className="hbt-settings__edgar">
      <p className="hbt-settings__current">
        Current: <span className="hbt-settings__value">{saved ?? "Not set"}</span>
      </p>
      {!readOnly && (
        <form
          className="hbt-settings__form"
          onSubmit={(e) => {
            e.preventDefault();
            onSave(draft);
          }}
        >
          <input
            className="hbt-settings__input"
            aria-label="EDGAR contact email"
            type="email"
            autoComplete="email"
            spellCheck={false}
            placeholder="you@example.com"
            value={draft}
            disabled={busy}
            onChange={(e) => setDraft(e.currentTarget.value)}
          />
          <button type="submit" className="hbt-settings__button" disabled={busy}>
            Save
          </button>
          {saved !== null && (
            <button
              type="button"
              className="hbt-settings__button hbt-settings__button--quiet"
              disabled={busy}
              onClick={() => onSave("")}
            >
              Clear
            </button>
          )}
        </form>
      )}
      {error && <ErrorState className="hbt-settings__inline-error" error={error} />}
    </div>
  );
}
