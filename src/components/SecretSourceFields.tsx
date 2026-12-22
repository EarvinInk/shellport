import { FolderSearch } from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { useState } from "react";
import { api } from "../lib/ipc";
import type { SecretSource } from "../lib/types";
import { useApp } from "../store";
import { Button, Field, Input, Select } from "./ui";

const KINDS: { value: SecretSource["kind"]; label: string; field: string; placeholder: string; hint: string }[] = [
  { value: "keyring", label: "System keyring", field: "Attributes", placeholder: "service=myapp username=deploy", hint: "As shown by Seahorse or secret-tool; needs secret-tool." },
  { value: "pass", label: "pass", field: "Entry", placeholder: "servers/web-1", hint: "The entry's first line is the password." },
  { value: "keepassxc", label: "KeePassXC", field: "Entry", placeholder: "Servers/web-1", hint: "Asks for the database password once, kept in memory only." },
  { value: "bitwarden", label: "Bitwarden (bw)", field: "Item name or id", placeholder: "web-1", hint: "Log in once with bw login; Shellport asks to unlock it." },
  { value: "onepassword", label: "1Password (op)", field: "Secret reference", placeholder: "op://Servers/web-1/password", hint: "Uses the 1Password CLI and its own unlock." },
];

export const newSource = (): SecretSource => ({ kind: "pass", reference: "" });

/** Pick an entry in a password manager. Used for hosts and databases. */
export function SecretSourceFields({ value, onChange }: { value: SecretSource; onChange: (s: SecretSource) => void }) {
  const { toast, error } = useApp();
  const [testing, setTesting] = useState(false);
  const k = KINDS.find((x) => x.value === value.kind)!;
  const browse = async () => {
    const f = await openDialog({ title: "KeePassXC database", filters: [{ name: "KeePass", extensions: ["kdbx"] }], multiple: false, directory: false });
    if (typeof f === "string") onChange({ ...value, database: f });
  };
  const test = async () => {
    setTesting(true);
    try {
      await api.secretSourceTest(value);
      toast(`Found the entry in ${k.label}`, "success");
    } catch (e) {
      error(e);
    } finally {
      setTesting(false);
    }
  };
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-[12rem_1fr] gap-4">
        <Field label="Password manager">
          <Select value={value.kind} onChange={(e) => onChange({ kind: e.target.value as SecretSource["kind"], reference: "" })}>
            {KINDS.map((x) => (
              <option key={x.value} value={x.value}>
                {x.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={k.field} hint={k.hint}>
          <div className="flex gap-2">
            <Input value={value.reference} onChange={(e) => onChange({ ...value, reference: e.target.value })} placeholder={k.placeholder} />
            <Button type="button" onClick={test} disabled={testing || !value.reference.trim()}>
              {testing ? "Checking…" : "Check"}
            </Button>
          </div>
        </Field>
      </div>
      {value.kind === "keepassxc" && (
        <Field label="Database file">
          <div className="flex gap-2">
            <Input value={value.database ?? ""} onChange={(e) => onChange({ ...value, database: e.target.value })} placeholder="~/passwords.kdbx" />
            <Button type="button" onClick={browse} title="Browse">
              <FolderSearch size={15} />
            </Button>
          </div>
        </Field>
      )}
      <p className="text-xs text-fg-subtle">Shellport stores only where to look. The password is read each time it connects and never saved.</p>
    </div>
  );
}
