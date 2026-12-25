import QRCode from "qrcode";
import { prisma } from "../../config/db.js";
import { env } from "../../config/env.js";
import { errors } from "../../utils/errors.js";
import { formatINR } from "../../utils/money.js";
import { WEEKDAYS } from "../../utils/shifts.js";
import { minutesToHHMM } from "../../utils/time.js";

/**
 * The clinic's booking link as a QR code, and a printable A4 poster for the reception desk:
 * patients scan it and land straight on this clinic's booking page (<PUBLIC_APP_URL>/c/<slug>).
 */

export const bookingUrl = (slug: string) => `${env.PUBLIC_APP_URL}/c/${slug}`;

const loadClinic = async (clinicId: string) => {
    const clinic = await prisma.clinic.findUnique({
        where: { id: clinicId },
        include: {
            doctors: {
                where: { isActive: true },
                orderBy: { displayName: "asc" },
                include: {
                    schedules: {
                        where: { isActive: true },
                        orderBy: [{ weekday: "asc" }, { startMinute: "asc" }],
                    },
                },
            },
        },
    });
    if (!clinic) throw errors.notFound("Clinic");
    return clinic;
};

/** The QR code alone (SVG: sharp at any print size). */
export const clinicQrSvg = async (clinicId: string) => {
    const clinic = await loadClinic(clinicId);
    const url = bookingUrl(clinic.slug);
    const svg = await QRCode.toString(url, { type: "svg", errorCorrectionLevel: "M", margin: 2 });
    return { svg, url, filename: `${clinic.slug}-booking-qr.svg` };
};

/** Escape text for HTML (clinic and doctor names are typed by users). */
const esc = (v: string | null | undefined) =>
    (v ?? "").replace(
        /[&<>"']/g,
        (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
    );

/** "Mon–Sat 10:00–13:00, Mon–Fri 17:00–21:00": a doctor's week, grouped by identical hours. */
export const weekSummary = (
    shifts: { weekday: number; startMinute: number; endMinute: number }[],
) => {
    const byHours = new Map<string, number[]>();
    for (const s of shifts) {
        const key = `${minutesToHHMM(s.startMinute)}–${minutesToHHMM(s.endMinute)}`;
        byHours.set(key, [...(byHours.get(key) ?? []), s.weekday]);
    }
    const short = (d: number) => WEEKDAYS[d].slice(0, 3);
    const days = (list: number[]) => {
        const sorted = [...new Set(list)].sort((a, b) => a - b);
        const runs: string[] = [];
        for (let i = 0; i < sorted.length;) {
            let j = i;
            while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
            runs.push(
                j - i >= 2
                    ? `${short(sorted[i])}–${short(sorted[j])}`
                    : sorted
                          .slice(i, j + 1)
                          .map(short)
                          .join(", "),
            );
            i = j + 1;
        }
        return runs.join(", ");
    };
    return [...byHours.entries()].map(([hours, list]) => `${days(list)} ${hours}`);
};

/** A printable A4 poster (open it in a browser and print, or save as PDF). */
export const clinicPosterHtml = async (clinicId: string) => {
    const clinic = await loadClinic(clinicId);
    const url = bookingUrl(clinic.slug);
    const qr = await QRCode.toString(url, { type: "svg", errorCorrectionLevel: "M", margin: 1 });
    const address = [clinic.addressLine, clinic.city, clinic.state, clinic.pinCode]
        .filter(Boolean)
        .join(", ");
    const doctors = clinic.doctors
        .map(
            (d) =>
                `<li><strong>${esc(d.displayName)}</strong>${d.specialty ? ` · ${esc(d.specialty)}` : ""}${
                    d.feePaise ? ` · ${esc(formatINR(d.feePaise))}` : ""
                }${
                    d.schedules.length
                        ? `<br><span class="hours">${weekSummary(d.schedules).map(esc).join("<br>")}</span>`
                        : ""
                }</li>`,
        )
        .join("");

    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(clinic.name)}: book your token</title>
<style>
  @page { size: A4; margin: 14mm; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: "Segoe UI", Roboto, "Noto Sans", "Noto Sans Devanagari", Arial, sans-serif; color: #111; background: #fff; }
  .poster { max-width: 182mm; margin: 0 auto; padding: 8mm 0; text-align: center; }
  h1 { font-size: 30pt; margin: 0 0 2mm; line-height: 1.15; }
  .meta { font-size: 12pt; color: #444; margin: 0 0 8mm; }
  .cta { font-size: 24pt; font-weight: 700; margin: 0; }
  .cta-hi { font-size: 18pt; margin: 2mm 0 6mm; }
  .qr { width: 95mm; height: 95mm; margin: 0 auto; }
  .qr svg { width: 100%; height: 100%; }
  .url { font-size: 13pt; margin: 4mm 0 8mm; word-break: break-all; }
  .steps { font-size: 12pt; color: #333; margin: 0 0 8mm; }
  ul { list-style: none; padding: 0; margin: 0 auto; max-width: 150mm; text-align: left; font-size: 12pt; }
  li { padding: 2.5mm 0; border-top: 1px solid #ddd; }
  .hours { color: #444; font-size: 11pt; }
  .tip { margin-top: 10mm; font-size: 9pt; color: #888; }
  @media print { .tip { display: none; } }
</style>
</head>
<body>
<main class="poster">
  <h1>${esc(clinic.name)}</h1>
  <p class="meta">${esc([clinic.category, address, clinic.phone].filter(Boolean).join(" · "))}</p>
  <p class="cta">Scan to book your token</p>
  <p class="cta-hi">टोकन बुक करने के लिए स्कैन करें</p>
  <div class="qr">${qr}</div>
  <p class="url">${esc(url)}</p>
  <p class="steps">Book from your phone · See your turn live · Come when it's time</p>
  ${doctors ? `<ul>${doctors}</ul>` : ""}
  <p class="tip">Print this page (Ctrl+P / ⌘P), or save it as PDF.</p>
</main>
</body>
</html>`;
    return { html, url };
};
