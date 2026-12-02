/**
 * Real vCard 3.0 (.vcf) generator & browser download trigger.
 * Escapes RFC-2426 / vCard 3.0 special characters cleanly.
 */
function escapeVCard(val = "") {
  return String(val)
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,");
}

function cleanPhone(raw = "") {
  const digits = String(raw).replace(/[^\d+]/g, "");
  return digits.startsWith("+") ? digits : `+${digits}`;
}

export function buildVCard(client) {
  const name = client.nombre || "Negocio Local";
  const person = client.personaContacto || name;
  const phone = cleanPhone(client.contacto?.telefono || "");
  const email = client.contacto?.email || "";
  const website = client.contacto?.sitioWeb || "";
  const address = client.contacto?.direccionTexto || "";
  const note = `${client.categoria || ""} — ${client.eslogan || ""}`.trim();

  const lines = [
    "BEGIN:VCARD",
    "VERSION:3.0",
    `FN:${escapeVCard(name)}`,
    `N:${escapeVCard(name)};${escapeVCard(person)};;;`,
    `ORG:${escapeVCard(name)}`,
    `TITLE:${escapeVCard(client.categoria || "Negocio Local Verificado")}`,
  ];

  if (phone) {
    lines.push(`TEL;TYPE=WORK,VOICE:${phone}`);
  }
  if (client.contacto?.whatsapp) {
    lines.push(`TEL;TYPE=CELL:${cleanPhone(client.contacto.whatsapp)}`);
  }
  if (email) {
    lines.push(`EMAIL;TYPE=INTERNET,WORK:${email}`);
  }
  if (website) {
    lines.push(`URL:${website}`);
  }
  if (address) {
    lines.push(`ADR;TYPE=WORK:;;${escapeVCard(address)};;;;`);
  }
  if (note) {
    lines.push(`NOTE:${escapeVCard(note)}`);
  }
  lines.push("END:VCARD");

  return lines.join("\r\n");
}

export function downloadVCard(client) {
  const content = buildVCard(client);
  const blob = new Blob([content], { type: "text/vcard;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${client.slug || "contacto"}.vcf`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1500);
  return content;
}
