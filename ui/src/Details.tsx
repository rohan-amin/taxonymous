import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { api, ApiError } from "./api";
import type { Address, Person, Profile } from "./api";

import { ACCOUNT_TYPES, ADDRESS_TYPES, Field, LISTS, newId, OWNERS, quiet, RECORDS, ROLE_NAME, ROLES } from "./fields";
import type { ListKey, RecordKey, Row } from "./fields";
import { FormattedInput } from "./format";

const NEW_PERSON: Person = { name: "", ssn: "", dob: "", role: "taxpayer", deceased: false, dod: "", occupation: "",
                               employer: "" };
const NEW_ADDRESS: Address = { street: "", city: "", state: "", zip: "", school_district: "" };

// `back`: what the fixed top bar shows on its left (the workspace's "Back to documents")
export function Details({ onSaved, onRunAll, back }: { onSaved: () => void; onRunAll: () => void;
                                                       back?: ReactNode }) {
  const [form, setForm] = useState<Profile | null>(null);
  const [path, setPath] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [hide, setHide] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "bad"; text: string; rerun?: boolean } | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api.profile().then((s) => {
      const p = s.profile;
      setForm({ ...p, people: p.people.length ? p.people : [{ ...NEW_PERSON, id: newId() }],
                addresses: p.addresses.length ? p.addresses : [{ ...NEW_ADDRESS, id: newId() }] });
      setPath(s.path);
      setErrors(s.errors);
    });
  }, []);

  if (!form) return <div className="viewer empty">Loading…</div>;

  const change = (next: Profile) => {
    setForm(next);
    setMessage(null);
  };
  const setPerson = (i: number, patch: Partial<Person>) =>
    change({ ...form, people: form.people.map((p, j) => (j === i ? { ...p, ...patch } : p)) });
  const setAddress = (i: number, patch: Partial<Address>) =>
    change({ ...form, addresses: form.addresses.map((a, j) => (j === i ? { ...a, ...patch } : a)) });
  const setItem = (key: ListKey, i: number, v: string) =>
    change({ ...form, [key]: form[key].map((x, j) => (j === i ? v : x)) });
  const setRecord = (key: RecordKey, i: number, patch: Row) =>
    change({ ...form, [key]: (form[key] as unknown as Row[]).map((r, j) => (j === i ? { ...r, ...patch } : r)) });
  const remove = <K extends keyof Profile>(key: K, i: number) =>
    change({ ...form, [key]: (form[key] as unknown[]).filter((_, j) => j !== i) });

  const save = async () => {
    setSaving(true);
    try {
      const s = await api.saveProfile(form);
      setErrors({});
      const n = s.processed?.length ?? 0;
      setMessage(s.changed === false ? { tone: "ok", text: "No changes to save." }
        : n ? { tone: "ok", text: `Saved. Cleaning ${n} document${n === 1 ? "" : "s"} again with these details.` }
          : { tone: "ok", text: "Saved." });
      onSaved();
    } catch (err) {
      const e = err as ApiError;
      setErrors(e.fields ?? {});
      setMessage({ tone: "bad", text: e.message });
    } finally {
      setSaving(false);
    }
  };

  const secret = hide ? " secret" : "";

  return (
    // Save is always on screen: in a top bar and a bottom bar that don't scroll; the details between do
    <div className="details-frame">
      <div className="details-bar top">
        <div>{back}</div>
        <button type="button" className="primary" onClick={save} disabled={saving}>{saving ? "Saving…" : "Save"}</button>
      </div>
    <div className="details">
      <div className="details-head">
        <h1>Your details</h1>
        <p className="muted">
          What you enter here is removed from every document, in whatever format it appears
          (<code>987654323</code>, <code>XXX-XX-4323</code>, <code>ABERNATHY, AVERY</code>…), and so is anything
          shaped like an SSN. Everything else stays readable, such as an employer's name and EIN. If a document
          shows something you want removed, add it here, or use <em>Add to my details</em> while reviewing it.
        </p>
        <p className="muted">
          How you type a number here doesn't matter either: a phone number, SSN, EIN or account number is removed
          by its digits, with or without dashes, spaces or brackets. The dashes fill in as you type only to make it
          easier to check.
        </p>
        <p className="muted small">{"taxonymousHost" in window  // the browser app: it's in your Taxonymous file
          ? "Kept in your Taxonymous file, never uploaded."
          : <>Saved only on your computer, never uploaded: <code>{path}</code></>}</p>
        <label className="check">
          <input type="checkbox" checked={hide} onChange={(e) => setHide(e.target.checked)} />
          hide numbers on screen
        </label>
        <label className="check" data-testid="keep-state">
          <input type="checkbox" checked={form.keep_state !== false}
                 onChange={(e) => change({ ...form, keep_state: e.target.checked })} />
          Leave the state readable in my addresses (your AI needs it for state taxes; the street, city and ZIP
          are still removed)
        </label>
      </div>

      <section>
        <h2>People</h2>
        <p className="muted">
          You, your spouse and your dependents: whoever appears on your return, including anyone who has
          died. A date of death is kept for reference and left readable in documents, since it matters for taxes.
        </p>
        {form.people.map((p, i) => (
          <div className="row person" key={i} data-testid="person">
            <Field label="Full name" error={errors[`people.${i}.name`]} wide>
              <input value={p.name} placeholder="e.g. First Middle Last" {...quiet}
                     onChange={(e) => setPerson(i, { name: e.target.value })} />
            </Field>
            <Field label="SSN or ITIN" error={errors[`people.${i}.ssn`]}>
              <FormattedInput format="ssn" className={secret} value={p.ssn} placeholder="e.g. 987-65-4320" {...quiet}
                              onValue={(v) => setPerson(i, { ssn: v })} />
            </Field>
            <Field label="Date of birth" error={errors[`people.${i}.dob`]}>
              <FormattedInput format="date" value={p.dob} placeholder="MM/DD/YYYY" {...quiet}
                              onValue={(v) => setPerson(i, { dob: v })} />
            </Field>
            <Field label="Who">
              <select value={p.role} onChange={(e) => setPerson(i, { role: e.target.value })}>
                {ROLES.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
              </select>
            </Field>
            <label className="deceased">
              <input type="checkbox" checked={!!p.deceased}
                     onChange={(e) => setPerson(i, { deceased: e.target.checked, dod: e.target.checked ? p.dod : "" })} />
              Deceased
            </label>
            {p.deceased ? (
              <Field label="Date of death" error={errors[`people.${i}.dod`]}>
                <FormattedInput format="date" value={p.dod ?? ""} placeholder="MM/DD/YYYY" {...quiet}
                                onValue={(v) => setPerson(i, { dod: v })} />
              </Field>
            ) : <div />}
            <button type="button" className="remove" title="Remove this person" aria-label="Remove this person"
                    onClick={() => remove("people", i)}>×</button>
            <Field label="Occupation" error={errors[`people.${i}.occupation`]} className="occupation">
              <input value={p.occupation ?? ""} placeholder="As on the return" {...quiet}
                     onChange={(e) => setPerson(i, { occupation: e.target.value })} />
            </Field>
            <Field label="Employer" error={errors[`people.${i}.employer`]} className="employer">
              <input value={p.employer ?? ""} placeholder="As on the W-2" {...quiet}
                     onChange={(e) => setPerson(i, { employer: e.target.value })} />
            </Field>
          </div>
        ))}
        <button type="button" onClick={() => change({ ...form, people: [...form.people,
          { ...NEW_PERSON, id: newId(), role: form.people.length ? "dependent" : "taxpayer" }] })}>Add a person</button>
      </section>

      <section>
        <h2>Addresses</h2>
        <p className="muted">Where you live now, and anywhere you lived during the year.</p>
        {form.addresses.map((a, i) => (
          <div className="row" key={i} data-testid="address">
            <div className="row-fields">
            <Field label="Street" error={errors[`addresses.${i}.street`]} wide>
              <input value={a.street} placeholder="e.g. 123 Main St Apt 4" {...quiet}
                     onChange={(e) => setAddress(i, { street: e.target.value })} />
            </Field>
            <Field label="City" error={errors[`addresses.${i}.city`]}>
              <input value={a.city} {...quiet} onChange={(e) => setAddress(i, { city: e.target.value })} />
            </Field>
            <Field label="State" error={errors[`addresses.${i}.state`]}>
              <input className="short" value={a.state} placeholder="e.g. WA" maxLength={2} {...quiet}
                     onChange={(e) => setAddress(i, { state: e.target.value })} />
            </Field>
            <Field label="ZIP" error={errors[`addresses.${i}.zip`]}>
              <input className="short" value={a.zip} placeholder="e.g. 98101" {...quiet}
                     onChange={(e) => setAddress(i, { zip: e.target.value })} />
            </Field>
            <Field label="School district" error={errors[`addresses.${i}.school_district`]}>
              <input value={a.school_district ?? ""} placeholder="Optional" {...quiet}
                     onChange={(e) => setAddress(i, { school_district: e.target.value })} />
            </Field>
            <Field label="Type" error={errors[`addresses.${i}.type`]}>
              <select value={a.type ?? ""} onChange={(e) => setAddress(i, { type: e.target.value })}>
                {ADDRESS_TYPES.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
              </select>
            </Field>
            </div>
            <button type="button" className="remove" title="Remove this address" aria-label="Remove this address"
                    onClick={() => remove("addresses", i)}>×</button>
          </div>
        ))}
        <button type="button" onClick={() => change({ ...form, addresses: [...form.addresses, { ...NEW_ADDRESS, id: newId() }] })}>
          Add an address
        </button>
      </section>

      {RECORDS.map(({ key, title, noun, add, hint, blank, fields }) => (
        <section key={key} data-testid={`records-${key}`}>
          <h2>{title}</h2>
          <p className="muted">{hint}</p>
          {(form[key] as unknown as Row[]).map((r, i) => (
            <div className="row" key={i} data-testid={`record-${key}`}>
              <div className="row-fields">
              {fields.map(({ f, label, placeholder, secret: isSecret, wide, format }) => (
                <Field key={f} label={label} error={errors[`${key}.${i}.${f}`]} wide={wide}>
                  <FormattedInput format={format} className={isSecret ? secret : ""} value={r[f] ?? ""}
                                  placeholder={placeholder} {...quiet} onValue={(v) => setRecord(key, i, { [f]: v })} />
                </Field>
              ))}
              {key === "accounts" && <>
                <Field label="Type">
                  <select value={r.type ?? ""} onChange={(e) => setRecord(key, i, { type: e.target.value })}>
                    {[...new Set(ACCOUNT_TYPES.map(([, , g]) => g))].map((g) => g
                      ? <optgroup key={g} label={g}>{ACCOUNT_TYPES.filter(([, , x]) => x === g).map(([v, label]) =>
                          <option key={v} value={v}>{label}</option>)}</optgroup>
                      : <option key="" value="">Not set</option>)}
                  </select>
                </Field>
                <Field label="Owner" className="owner">
                  <select value={r.owner ?? ""} onChange={(e) => setRecord(key, i, { owner: e.target.value })}>
                    {OWNERS.slice(0, 1).map(([v, label]) => <option key={v} value={v}>{label}</option>)}
                    {form.people.filter((p) => p.id && p.name.trim()).map((p) => (
                      <option key={p.id} value={p.id}>{p.name} ({ROLE_NAME[p.role] ?? "Other"})</option>))}
                    {OWNERS.slice(1).map(([v, label]) => <option key={v} value={v}>{label}</option>)}
                  </select>
                </Field>
              </>}
              </div>
              <button type="button" className="remove" title={`Remove this ${noun}`} aria-label={`Remove this ${noun}`}
                      onClick={() => remove(key, i)}>×</button>
            </div>
          ))}
          <button type="button" onClick={() => change({ ...form, [key]: [...form[key], { ...blank }] })}>{add}</button>
        </section>
      ))}

      {LISTS.map(({ key, title, label, add, placeholder, format }) => (
        <section key={key} data-testid={`list-${key}`}>
          <h2>{title}</h2>
          {form[key].map((v, i) => (
            <div className="row" key={i}>
              <Field label={`${label} ${i + 1}`} error={errors[`${key}.${i}`]} wide>
                <FormattedInput format={format} value={v} placeholder={placeholder} {...quiet}
                                onValue={(x) => setItem(key, i, x)} />
              </Field>
              <button type="button" className="remove" title={`Remove this ${label.toLowerCase()}`}
                      aria-label={`Remove ${label.toLowerCase()} ${i + 1}`} onClick={() => remove(key, i)}>×</button>
            </div>
          ))}
          <button type="button" onClick={() => change({ ...form, [key]: [...form[key], ""] })}>
            {add}
          </button>
        </section>
      ))}

    </div>
      <div className="details-bar bottom details-foot">
        <button type="button" className="primary" onClick={save} disabled={saving}>
          {saving ? "Saving…" : "Save"}
        </button>
        {message && (
          <span className={`save-message ${message.tone}`} data-testid="details-message">
            {message.text}
            {message.rerun && <button type="button" onClick={onRunAll}>Run all again</button>}
          </span>
        )}
      </div>
    </div>
  );
}
