import { call } from "./model";

// The host bundles an immutable IANA catalog. Export accepts every host
// alias, even when this WebView cannot use it for local display.
let resolved: ReadonlySet<string> | undefined;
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
      resolved = new Set(names);
      return resolved;
    })
    .catch((error) => {
      catalog = undefined;
      throw error;
    });
  return catalog;
}

// A missing referenced zone can mean a truncated directory. Invalidate
// only that generation. The next explicit request may fetch it again.
export function invalidateHostZones(observed: ReadonlySet<string>) {
  if (observed === resolved) {
    resolved = undefined;
    catalog = undefined;
  }
}
