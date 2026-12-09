import { afterAll, beforeAll, vi } from "vitest";

/**
 * Tests that read formatted numbers or times ("4,000", "10:00:00") would otherwise follow the PC's
 * Windows region (Arabic digits under ar-SA, for example). This pins the default locale used when
 * the app's code passes none, for the test file that calls it. The app itself is unchanged.
 */
export function pinLocale(locale = "en-US"): void {
  const pick = (l: unknown) => (l === undefined || (Array.isArray(l) && l.length === 0) ? locale : l);
  const number = Number.prototype.toLocaleString;
  const time = Date.prototype.toLocaleTimeString;
  const date = Date.prototype.toLocaleDateString;
  const both = Date.prototype.toLocaleString;
  beforeAll(() => {
    vi.spyOn(Number.prototype, "toLocaleString").mockImplementation(function (this: number, l, o) {
      return number.call(this, pick(l) as Intl.LocalesArgument, o);
    });
    vi.spyOn(Date.prototype, "toLocaleTimeString").mockImplementation(function (this: Date, l, o) {
      return time.call(this, pick(l) as Intl.LocalesArgument, o);
    });
    vi.spyOn(Date.prototype, "toLocaleDateString").mockImplementation(function (this: Date, l, o) {
      return date.call(this, pick(l) as Intl.LocalesArgument, o);
    });
    vi.spyOn(Date.prototype, "toLocaleString").mockImplementation(function (this: Date, l, o) {
      return both.call(this, pick(l) as Intl.LocalesArgument, o);
    });
  });
  afterAll(() => {
    vi.restoreAllMocks();
  });
}
