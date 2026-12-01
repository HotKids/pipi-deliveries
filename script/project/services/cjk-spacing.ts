/**
 * Display-only CJK / ASCII alphanumeric spacing helper (owner 2026-11-30 §6.11:
 * 「中英文之前应该要加空格 ios 的是对的」「全都加」「完全没有例外」).
 *
 * Inserts a single ASCII space between any CJK ideograph and any ASCII letter or digit
 * ([A-Za-z0-9]). Full-width punctuation and pure ASCII alphanumeric runs stay untouched;
 * storage, deduplication, recognition, search, and clipboard copy retain raw values.
 */

const CJK_TO_ASCII_ALNUM_RE =
  /([\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u{20000}-\u{323af}])([A-Za-z0-9])/gu
const ASCII_ALNUM_TO_CJK_RE =
  /([A-Za-z0-9])([\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u{20000}-\u{323af}])/gu

export function formatCjkSpacing(text: string | null | undefined): string {
  if (!text || text.length < 2) return text ?? ""
  return text
    .replace(CJK_TO_ASCII_ALNUM_RE, "$1 $2")
    .replace(ASCII_ALNUM_TO_CJK_RE, "$1 $2")
}
