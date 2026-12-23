/**
 * Generates the ER diagram docs from prisma/schema.prisma:
 *   docs/database.dbml    paste into https://dbdiagram.io (Import → DBML) for the dbdiagram look
 *   docs/er-diagram.html  standalone, offline, interactive diagram (drag, zoom, highlight)
 *
 * Run:  npm run docs:er
 * Re-run after every schema change so the docs never drift.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EXAMPLES } from "./er-examples.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const schemaPath = join(root, "prisma", "schema.prisma");
const templatePath = join(root, "scripts", "er-diagram.template.html");
const outDbml = join(root, "docs", "database.dbml");
const outHtml = join(root, "docs", "er-diagram.html");

// ── Domain groups: drive colours and DBML TableGroups ──
const GROUPS: { key: string; label: string; color: string; tables: string[] }[] = [
    { key: "control", label: "Control plane (our staff)", color: "#f87171", tables: ["PlatformUser", "PlatformSession", "SupportAccessGrant", "PlatformDailyMetrics", "UsageRecord"] },
    { key: "billing", label: "Plans & SaaS billing", color: "#a78bfa", tables: ["Plan", "PlanPrice", "Subscription", "PlatformInvoice"] },
    { key: "identity", label: "Customer accounts & staff", color: "#60a5fa", tables: ["Organization", "OrganizationMember", "User", "Membership", "AuthSession"] },
    { key: "clinic", label: "Clinic setup", color: "#34d399", tables: ["Clinic", "FormField", "Doctor", "DoctorSchedule", "ScheduleException"] },
    { key: "queue", label: "Queue", color: "#fbbf24", tables: ["QueueSession", "SessionBreak", "QueueEvent", "Token", "Consultation"] },
    { key: "patient", label: "Patients", color: "#f472b6", tables: ["PatientAccount", "Patient", "OtpChallenge"] },
    { key: "money", label: "Money & messaging", color: "#fb923c", tables: ["Payment", "WebhookEvent", "NotificationLog"] },
    { key: "analytics", label: "Analytics & compliance", color: "#94a3b8", tables: ["DoctorStats", "DailyDoctorStats", "AuditLog"] },
];

// ── Default layout: columns left→right, tables stacked top→bottom.
// Ordered along the main flow: our staff → plans/billing → customer org → staff → clinic → doctor
// → session → token → patient/payment, so most links run between neighbouring columns.
const LAYOUT: string[][] = [
    ["PlatformUser", "PlatformSession", "SupportAccessGrant", "PlatformDailyMetrics"],
    ["Plan", "PlanPrice", "Subscription", "PlatformInvoice"],
    ["Organization", "OrganizationMember", "UsageRecord"],
    ["User", "Membership", "AuthSession", "AuditLog"],
    ["Clinic", "FormField"],
    ["Doctor", "DoctorSchedule", "ScheduleException", "DoctorStats", "DailyDoctorStats"],
    ["QueueSession", "SessionBreak", "QueueEvent"],
    ["Token", "Consultation", "NotificationLog"],
    ["Patient", "PatientAccount", "OtpChallenge", "Payment", "WebhookEvent"],
];

// ── Minimal parser for our own (prisma-formatted) schema ─────────────────────
type Field = {
    name: string;
    type: string;
    list: boolean;
    optional: boolean;
    pk: boolean;
    unique: boolean;
    def?: string;
    dbDate: boolean;
    updatedAt: boolean;
    relation?: { fields: string[]; references: string[] };
    doc: string;
};
type Model = { name: string; doc: string; fields: Field[]; indexes: { cols: string[]; unique: boolean }[] };
type Enum = { name: string; values: { name: string; doc: string }[] };

const src = readFileSync(schemaPath, "utf8").replace(/\r\n/g, "\n");
const models: Model[] = [];
const enums: Enum[] = [];

const splitComment = (line: string) => {
    const i = line.indexOf(" //");
    return i === -1 ? { code: line, comment: "" } : { code: line.slice(0, i), comment: line.slice(i + 3).replace(/^\/?\s*/, "").trim() };
};

const blockRe = /((?:^\/\/\/.*\n)*)^(model|enum)\s+(\w+)\s*\{([\s\S]*?)^\}/gm;
for (const m of src.matchAll(blockRe)) {
    const [, docBlock, kind, name, body] = m;
    const blockDoc = docBlock.split("\n").map((l) => l.replace(/^\/\/\/\s?/, "").trim()).filter(Boolean).join(" ");
    const lines = body.split("\n");

    if (kind === "enum") {
        const values = lines
            .map((l) => splitComment(l.trim()))
            .filter(({ code }) => /^\w+$/.test(code.trim()))
            .map(({ code, comment }) => ({ name: code.trim(), doc: comment }));
        enums.push({ name, values });
        continue;
    }

    const model: Model = { name, doc: blockDoc, fields: [], indexes: [] };
    let pendingDoc: string[] = [];
    for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        if (line.startsWith("///")) { pendingDoc.push(line.replace(/^\/\/\/\s?/, "")); continue; }
        if (line.startsWith("//")) continue;
        const idx = line.match(/^@@(index|unique)\(\[([^\]]+)\]/);
        if (idx) {
            model.indexes.push({ unique: idx[1] === "unique", cols: idx[2].split(",").map((s) => s.trim()) });
            continue;
        }
        if (line.startsWith("@@")) continue;
        const { code, comment } = splitComment(line);
        const fm = code.match(/^(\w+)\s+(\w+)(\[\])?(\?)?\s*(.*)$/);
        if (!fm) continue;
        const [, fname, ftype, list, opt, attrs] = fm;
        const rel = attrs.match(/@relation\([^)]*fields:\s*\[([^\]]*)\][^)]*references:\s*\[([^\]]*)\]/);
        const def = attrs.match(/@default\(((?:[^()]|\([^()]*\))*)\)/);
        model.fields.push({
            name: fname,
            type: ftype,
            list: !!list,
            optional: !!opt,
            pk: /@id\b/.test(attrs),
            unique: /@unique\b/.test(attrs),
            def: def?.[1],
            dbDate: /@db\.Date\b/.test(attrs),
            updatedAt: /@updatedAt\b/.test(attrs),
            relation: rel ? { fields: rel[1].split(",").map((s) => s.trim()), references: rel[2].split(",").map((s) => s.trim()) } : undefined,
            doc: [...pendingDoc, comment].filter(Boolean).join(" "),
        });
        pendingDoc = [];
    }
    models.push(model);
}

const modelNames = new Set(models.map((m) => m.name));
const enumNames = new Set(enums.map((e) => e.name));
const isRelationField = (f: Field) => modelNames.has(f.type);

// ── Relations ────────────────────────────────────────────────────────────────
type Ref = { fromTable: string; fromField: string; toTable: string; toField: string; many: boolean; optional: boolean; tenant: boolean };
const refs: Ref[] = [];
for (const m of models) {
    for (const f of m.fields) {
        if (!f.relation) continue;
        f.relation.fields.forEach((fk, i) => {
            const fkField = m.fields.find((x) => x.name === fk)!;
            refs.push({
                fromTable: m.name,
                fromField: fk,
                toTable: f.type,
                toField: f.relation!.references[i],
                many: !(fkField.unique || fkField.pk), // FK unique => one-to-one
                optional: fkField.optional,
                tenant: fk === "clinicId" && f.type === "Clinic",
            });
        });
    }
}
const fkSet = new Set(refs.map((r) => `${r.fromTable}.${r.fromField}`));

const sqlType = (f: Field) => {
    if (enumNames.has(f.type)) return f.type;
    switch (f.type) {
        case "String": return "varchar";
        case "Int": return "int";
        case "BigInt": return "bigint";
        case "Float": return "float";
        case "Boolean": return "bool";
        case "Json": return "jsonb";
        case "DateTime": return f.dbDate ? "date" : "timestamptz";
        default: return f.type.toLowerCase();
    }
};

const groupOf = (t: string) => GROUPS.find((g) => g.tables.includes(t))?.key ?? "analytics";

// ── Example values (scripts/er-examples.ts) ──────────────────────────────────
type ExampleView = { text: string; kind: "str" | "num" | "bool" | "null" | "json" | "enum"; hint: string } | null;
const warnings: string[] = [];
const exampleFor = (model: Model, f: Field): ExampleView => {
    const row = EXAMPLES[model.name];
    if (!row || !(f.name in row)) {
        warnings.push(`no example for ${model.name}.${f.name}`);
        return null;
    }
    let v: unknown = row[f.name];
    let hint = "";
    if (v && typeof v === "object" && "__ex" in v) {
        hint = (v as { hint: string }).hint;
        v = (v as { v: unknown }).v;
    }
    if (v === null) {
        if (!f.optional) warnings.push(`${model.name}.${f.name} is NOT NULL but its example is null`);
        return { text: "null", kind: "null", hint };
    }
    if (enumNames.has(f.type)) {
        const values = enums.find((e) => e.name === f.type)!.values.map((x) => x.name);
        if (!values.includes(String(v))) warnings.push(`${model.name}.${f.name}: "${v}" is not a ${f.type} value`);
        return { text: String(v), kind: "enum", hint };
    }
    if (typeof v === "number") return { text: String(v), kind: "num", hint };
    if (typeof v === "boolean") return { text: String(v), kind: "bool", hint };
    if (typeof v === "object") return { text: JSON.stringify(v), kind: "json", hint };
    return { text: String(v), kind: "str", hint };
};
for (const m of models) {
    if (!EXAMPLES[m.name]) continue;
    const cols = new Set(m.fields.map((f) => f.name));
    for (const k of Object.keys(EXAMPLES[m.name])) if (!cols.has(k)) warnings.push(`example ${m.name}.${k} has no such column`);
}
for (const t of Object.keys(EXAMPLES)) if (!modelNames.has(t)) warnings.push(`example table ${t} is not in the schema`);

// ── DBML ─────────────────────────────────────────────────────────────────────
const q = (s: string) => s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
const dbmlDefault = (f: Field) => {
    const d = f.def!;
    if (/^\w+\(.*\)$/.test(d)) return `\`${d}\``;
    if (/^".*"$/.test(d)) return `'${q(d.slice(1, -1))}'`;
    if (/^(true|false|-?\d+(\.\d+)?)$/.test(d)) return d;
    return `'${q(d)}'`; // enum literal
};

let dbml = `// GENERATED from prisma/schema.prisma by scripts/generate-er-diagram.ts. Do not edit by hand.
// Paste into https://dbdiagram.io (Import → DBML) to view.

Project clinic_queue {
  database_type: 'PostgreSQL'
  Note: 'Clinic Token Queue SaaS: schema v1. Design notes: docs/DATABASE_DESIGN.md'
}

`;
for (const e of enums) {
    dbml += `Enum "${e.name}" {\n`;
    for (const v of e.values) dbml += `  "${v.name}"${v.doc ? ` [note: '${q(v.doc)}']` : ""}\n`;
    dbml += `}\n\n`;
}
for (const m of models) {
    dbml += `Table "${m.name}" {\n`;
    for (const f of m.fields.filter((x) => !isRelationField(x))) {
        const settings: string[] = [];
        if (f.pk) settings.push("pk");
        if (f.pk && f.def === "autoincrement()") settings.push("increment");
        else if (!f.pk && !f.optional) settings.push("not null");
        if (f.unique) settings.push("unique");
        if (f.def && f.def !== "autoincrement()") settings.push(`default: ${dbmlDefault(f)}`);
        const exv = exampleFor(m, f);
        const eg = exv ? `e.g. ${exv.text}${exv.hint ? ` (${exv.hint})` : ""}` : "";
        const note = [f.doc, eg].filter(Boolean).join(" | ");
        if (note) settings.push(`note: '${q(note)}'`);
        dbml += `  "${f.name}" ${enumNames.has(f.type) ? `"${f.type}"` : sqlType(f)}${settings.length ? ` [${settings.join(", ")}]` : ""}\n`;
    }
    if (m.indexes.length) {
        dbml += `\n  indexes {\n`;
        for (const ix of m.indexes) dbml += `    (${ix.cols.map((c) => `"${c}"`).join(", ")})${ix.unique ? " [unique]" : ""}\n`;
        dbml += `  }\n`;
    }
    if (m.doc) dbml += `\n  Note: '${q(m.doc)}'\n`;
    dbml += `}\n\n`;
}
for (const r of refs) {
    dbml += `Ref: "${r.fromTable}"."${r.fromField}" ${r.many ? ">" : "-"} "${r.toTable}"."${r.toField}"\n`;
}
dbml += `\n`;
for (const g of GROUPS) {
    dbml += `TableGroup ${g.key} [color: ${g.color}] {\n${g.tables.map((t) => `  "${t}"`).join("\n")}\n}\n\n`;
}
writeFileSync(outDbml, dbml);

// ── HTML ─────────────────────────────────────────────────────────────────────
const data = {
    hash: createHash("sha1").update(src).digest("hex").slice(0, 10),
    generatedAt: new Date().toISOString().slice(0, 10),
    groups: GROUPS.map(({ key, label, color }) => ({ key, label, color })),
    layout: LAYOUT,
    models: models.map((m) => ({
        name: m.name,
        group: groupOf(m.name),
        doc: m.doc,
        fields: m.fields.filter((f) => !isRelationField(f)).map((f) => ({
            name: f.name,
            type: sqlType(f),
            isEnum: enumNames.has(f.type),
            pk: f.pk,
            fk: fkSet.has(`${m.name}.${f.name}`),
            unique: f.unique,
            nullable: f.optional,
            def: f.def ?? null,
            doc: f.doc,
            example: exampleFor(m, f),
        })),
        indexes: m.indexes,
    })),
    enums,
    refs,
};
const template = readFileSync(templatePath, "utf8");
writeFileSync(outHtml, template.replace("/*__DATA__*/null", JSON.stringify(data).replace(/</g, "\\u003c")));

console.log(`ER docs generated: ${models.length} tables, ${enums.length} enums, ${refs.length} relations`);
console.log(`  ${outDbml}\n  ${outHtml}`);
const uniqueWarnings = [...new Set(warnings)]; // exampleFor runs for both DBML and HTML
if (uniqueWarnings.length) {
    console.warn(`\n⚠ ${uniqueWarnings.length} example issue(s), fix in scripts/er-examples.ts:`);
    for (const w of uniqueWarnings) console.warn(`  - ${w}`);
} else {
    console.log("  Examples: every column has a valid example ✓");
}
