/**
 * `text` without the characters of `chars` at its end. In place of `/[…]+$/`, whose time grows with the square of a long
 * run of them that is not at the end.
 */
export function withoutTrailing(text: string, chars: string): string {
  let end = text.length;
  while (end > 0 && chars.includes(text.charAt(end - 1))) end -= 1;
  return text.slice(0, end);
}
