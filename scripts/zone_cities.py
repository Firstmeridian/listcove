"""Rebuild src/zone-cities.json from Unicode CLDR 48 common/main/zh.xml."""
from hashlib import sha256
import json
from pathlib import Path
import sys
import xml.etree.ElementTree as ET

# CLDR keeps stable keys when IANA renames a place. Use the current IDs in
# the picker, while the core still accepts the old IDs from saved settings.
RENAMED = {
    'Africa/Asmera': 'Africa/Asmara',
    'America/Coral_Harbour': 'America/Atikokan',
    'America/Godthab': 'America/Nuuk',
    'America/Indianapolis': 'America/Indiana/Indianapolis',
    'America/Louisville': 'America/Kentucky/Louisville',
    **{f'America/{city}': f'America/Argentina/{city}'
       for city in ('Buenos_Aires', 'Catamarca', 'Cordoba', 'Jujuy', 'Mendoza')},
    'Asia/Calcutta': 'Asia/Kolkata',
    'Asia/Katmandu': 'Asia/Kathmandu',
    'Asia/Rangoon': 'Asia/Yangon',
    'Asia/Saigon': 'Asia/Ho_Chi_Minh',
    'Atlantic/Faeroe': 'Atlantic/Faroe',
    'Europe/Kiev': 'Europe/Kyiv',
    'Pacific/Enderbury': 'Pacific/Kanton',
    'Pacific/Ponape': 'Pacific/Pohnpei',
    'Pacific/Truk': 'Pacific/Chuuk',
}


def main(source):
    data = source.read_bytes()
    if sha256(data).hexdigest() != 'b1ef8bcadcf19fa8914d9ba812a7bcec124c72fecbf4acea02e4c8bd2fe51866':
        raise ValueError('Review the CLDR release, license and zone renames before updating')
    cities = {}
    for entry in ET.fromstring(data).findall('./dates/timeZoneNames/zone'):
        name = entry.findtext('exemplarCity')
        key = entry.get('type')
        if name and key != 'Etc/Unknown':
            cities[RENAMED.get(key, key)] = name
    if len(cities) != 418 or len(set(cities.values())) != len(cities):
        raise ValueError('Missing or ambiguous city labels')
    out = Path(__file__).resolve().parents[1] / 'src' / 'zone-cities.json'
    out.write_text(json.dumps({'cities': cities, 'renamed': RENAMED}, ensure_ascii=False, sort_keys=True, indent=2) + '\n', encoding='utf-8')


if __name__ == '__main__':
    main(Path(sys.argv[1]))
