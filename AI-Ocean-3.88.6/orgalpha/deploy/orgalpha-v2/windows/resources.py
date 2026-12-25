from struct import pack, pack_into, unpack_from


def aligned(data):
    return data + bytes(-len(data) % 4)


def utf16(text):
    return (text + '\0').encode('utf-16-le')


def block(name, value=b'', children=(), text=True):
    size = len(value) // 2 if text else len(value)
    data = aligned(pack('<HHH', 0, size, text) + utf16(name)) + value
    for child in children:
        data = aligned(data) + child
    return pack('<H', len(data)) + data[2:]


def version_info(name, version):
    major, minor, patch = map(int, version.split('.'))
    words = (major << 16 | minor, patch << 16)
    fixed = pack('<13I', 0xFEEF04BD, 0x10000, *words, *words, 0x3F, 0, 0x40004, 1, 0, 0, 0)
    strings = {
        'CompanyName': '示例甲企业有限公司', 'FileDescription': name, 'FileVersion': version,
        'InternalName': 'AiOcean.Orgalpha.Workbench', 'OriginalFilename': name + '.exe',
        'ProductName': name, 'ProductVersion': version
    }
    table = block('080404B0', children=[block(key, utf16(value)) for key, value in strings.items()])
    translation = block('Translation', pack('<HH', 0x0804, 1200), text=False)
    return block('VS_VERSION_INFO', fixed,
                 [block('StringFileInfo', children=[table]), block('VarFileInfo', children=[translation])], False)


def windows_resources(ico, name, version):
    reserved, kind, count = unpack_from('<3H', ico)
    if reserved != 0 or kind != 1 or not count:
        raise ValueError('企业甲 ICO 文件无效')
    images, group = {}, ico[:6]
    for index in range(count):
        start = 6 + 16 * index
        length, offset = unpack_from('<II', ico, start + 8)
        images[index + 1] = {0x804: ico[offset:offset + length]}
        group += ico[start:start + 12] + pack('<H', index + 1)
    manifest = f'''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <assemblyIdentity type="win32" name="AiOcean.Orgalpha.Workbench" version="{version}.0" processorArchitecture="amd64"/>
  <description>{name}</description>
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3"><security><requestedPrivileges>
    <requestedExecutionLevel level="asInvoker" uiAccess="false"/>
  </requestedPrivileges></security></trustInfo>
</assembly>'''.encode()
    tree = {3: images, 14: {1: {0x804: group}}, 16: {1: {0x804: version_info(name, version)}},
            24: {1: {0: manifest}}}
    section, relocations = bytearray(), bytearray()

    def append(entries):
        offset = len(section)
        section.extend(pack('<12xHH', 0, len(entries)) + bytes(8 * len(entries)))
        for i, (key, value) in enumerate(entries.items()):
            address = len(section)
            if isinstance(value, dict):
                address |= 0x80000000
                append(value)
            else:
                relocations.extend(pack('<IIH', address, 0, 3))  # IMAGE_REL_AMD64_ADDR32NB
                section.extend(pack('<4I', address + 16, len(value), 0, 0) + aligned(value))
            pack_into('<II', section, offset + 16 + 8 * i, key, address)

    append(tree)
    reloc = 60 + len(section)
    header = pack('<HHIIIHH', 0x8664, 1, 0, reloc + len(relocations), 1, 0, 0)
    header += pack('<8s6IHHI', b'.rsrc', 0, 0, len(section), 60, reloc, 0, len(relocations) // 10, 0, 0x40300040)
    symbol = pack('<8sIHHBBI', b'.rsrc', 0, 1, 0, 3, 0, 4)
    return header + section + relocations + symbol
