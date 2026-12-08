/**
 * Encabezado `Content-Disposition` seguro para cualquier nombre de archivo.
 *
 * Node rechaza (ERR_INVALID_CHAR → 500) los encabezados con caracteres fuera
 * de Latin-1, p.ej. el guion largo de "Manual – Mi computadora.pdf". Por eso
 * va un `filename` ASCII de respaldo más `filename*` (RFC 6266/5987) con el
 * nombre real en UTF-8, que es el que usan los navegadores.
 */
export const contentDisposition = (type: "inline" | "attachment", fileName: string): string => {
  const name = fileName.replace(/[\r\n"]/g, "").trim() || "archivo";
  const ascii =
    name
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/[^\x20-\x7e]/g, "_")
      .replace(/[\\%]/g, "_") || "archivo";
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
};
