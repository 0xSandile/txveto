import { stripVTControlCharacters } from "node:util";

export function terminal(value: string) {
  return stripVTControlCharacters(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
}
