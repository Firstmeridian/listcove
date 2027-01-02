import { useMemo, useState } from "react";
import { Picker } from "./controls";
import { hostZones } from "./host-zones";
import { useClock, useLanguage, useText, type Lang } from "./model";
import catalog from "./zone-cities.json";

const chinese = new Map(Object.entries(catalog.cities));
const renamed = new Map(Object.entries(catalog.renamed));
const representative = (id: string) => renamed.get(id) ?? id;
const popular = [
  "UTC",
  "Asia/Hong_Kong",
  "Asia/Shanghai",
  "Asia/Taipei",
  "Asia/Macau",
  "Asia/Singapore",
  "Asia/Tokyo",
  "Asia/Seoul",
  "Asia/Bangkok",
  "Asia/Kolkata",
  "Asia/Dubai",
  "Europe/London",
  "Europe/Paris",
  "Europe/Berlin",
  "Europe/Moscow",
  "Africa/Johannesburg",
  "Africa/Cairo",
  "America/New_York",
  "America/Toronto",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "America/Vancouver",
  "America/Sao_Paulo",
  "Australia/Sydney",
  "Pacific/Auckland",
];

function place(id: string) {
  return id.slice(id.lastIndexOf("/") + 1).replaceAll("_", " ");
}

export function zoneLabel(zone: string, lang: Lang) {
  const id = representative(zone);
  if (id === "Asia/Shanghai")
    return lang === "en" ? "Beijing / Shanghai" : "北京 / 上海";
  const label = chinese.get(id);
  if (!label) return id;
  return lang === "en" ? place(id) : label;
}

// The bundled name set and the WebView's capabilities are fixed for this
// window. Do not recalculate them per task, per keystroke or per clock tick.
let directory: Promise<{ all: string[]; display: string[] }> | undefined;
function availableZones() {
  directory ??= hostZones()
    .then((names) => {
      const all = Array.from(names);
      const known = new Set<string>();
      try {
        for (const name of Intl.supportedValuesOf?.("timeZone") ?? [])
          known.add(name);
      } catch {
        // Some WebViews provide the method but not this key. Check each ID below.
      }
      const display = all.filter((id) => {
        if (id === "UTC" || known.has(id)) return true;
        // The WebView can support aliases omitted by supportedValuesOf.
        try {
          new Intl.DateTimeFormat("en", { timeZone: id });
          return true;
        } catch {
          return false;
        }
      });
      return { all, display };
    })
    .catch((err) => {
      directory = undefined;
      throw err;
    });
  return directory;
}

type ZoneProps = { onOpen?: () => void } & (
  | {
      label: string;
      value?: string;
      change: (zone: string | undefined) => void;
      followSystem: true;
    }
  | {
      label: string;
      value: string;
      change: (zone: string) => void;
      followSystem?: false;
    }
);

export function ZonePicker(props: ZoneProps) {
  const { system } = useClock();
  const t = useText(),
    lang = useLanguage();
  const [names, setNames] = useState<string[]>();
  const [failed, setFailed] = useState(false);
  const { value, followSystem } = props;
  // Show a saved legacy spelling under its city without rewriting it.
  const selected = value
    ? names?.includes(representative(value))
      ? representative(value)
      : value
    : "system";
  const follow = t(
    `跟随系统（${zoneLabel(system, lang)}）`,
    `Follow system (${zoneLabel(system, lang)})`,
  );
  async function load() {
    if (names) return;
    setFailed(false);
    try {
      const data = await availableZones();
      setNames(followSystem ? data.display : data.all);
    } catch {
      setFailed(true);
    }
  }
  const options = useMemo(() => {
    if (!names) return { items: [], limit: 0 };
    const available = new Set(names);
    const featured = new Set(
      [selected, representative(system), ...popular].filter((id) =>
        available.has(id),
      ),
    );
    const more = names.filter((id) => !featured.has(id));
    const city = (id: string) => {
      const english = zoneLabel(id, "en");
      const zh = zoneLabel(id, "zh-CN");
      return {
        id,
        name: renamed.has(id) ? id : lang === "en" ? english : zh,
        deleted: false,
        terms: [id, id.replaceAll("_", " "), english, zh]
          .join("\n")
          .toLowerCase(),
        // Preserve exact ID lookup for old aliases and fixed offsets, but
        // never fill the city browser with duplicated or reversed GMT names.
        exactOnly: id !== selected && id !== "UTC" && !chinese.has(id),
      };
    };
    const collator = new Intl.Collator(lang);
    const common = [...featured].map(city);
    const rest = more
      .map(city)
      .sort((a, b) => collator.compare(a.name, b.name));
    const items = followSystem
      ? [{ id: "system", name: follow, deleted: false }, ...common, ...rest]
      : [...common, ...rest];
    return {
      items,
      limit:
        common.filter((item) => !item.exactOnly).length +
        Number(!!followSystem),
    };
  }, [names, selected, lang, system, follow, followSystem]);
  return (
    <div className="field zone-setting">
      <span>{props.label}</span>
      <Picker
        label={props.label}
        items={options.items}
        selected={[selected]}
        empty={value ? zoneLabel(value, lang) : follow}
        onOpen={() => {
          props.onOpen?.();
          void load();
        }}
        preview={{
          limit: options.limit,
          label: t("查看全部城市", "Show all cities"),
        }}
        searchHint={t("搜索城市或时区…", "Search cities or time zones…")}
        change={([id]) => {
          if (props.followSystem)
            props.change(id === "system" ? undefined : id);
          else props.change(id);
        }}
      />
      {failed && (
        <p role="alert" className="error">
          {t(
            "时区列表加载失败，请重新打开选择器。",
            "Could not load time zones. Reopen the picker to try again.",
          )}
        </p>
      )}
    </div>
  );
}
