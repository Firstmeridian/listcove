import { call } from "./model";

// The host bundles an immutable IANA catalog. Export accepts every host
// alias, even when this WebView cannot use it for local display.
let catalog: Promise<ReadonlySet<string>> | undefined;
export function hostZones() {
  catalog ??= call<string[]>("list_timezones")
    .then((names) => {
      if (
        !Array.isArray(names) ||
        !names.includes("UTC") ||
        !names.every((name) => typeof name === "string" && !!name)
      )
        throw Error("invalid_zone_directory");
      return new Set(names);
    })
    .catch((error) => {
      catalog = undefined;
      throw error;
    });
  return catalog;
}
