#!/usr/bin/env python3
"""
How to use:

1. You will need python 3.6 or newer installed on the system
   (You don't need to install any other libraries, just base python)

2. You will need to provide doppleganger's disassembly of SMB1

3. You will need to provide either the .chr file for SMB1, or the .nes file for SMB1

4. You will need to run the script in a terminal with this command:

   python "Path/to/script" "Path/to/disassembly" "Path/to/chr/or/nes/file" "Path/to/output/bk2"
"""
import base64, hashlib, re, struct, sys, zipfile, zlib

# ------------------------------------------------------------------ 6502 assembler (x816-style source)
OPTABLE = "adc=abs:6D,absx:7D,absy:79,imm:69,indx:61,indy:71,zp:65,zpx:75 and=abs:2D,absx:3D,absy:39,imm:29,indx:21,indy:31,zp:25,zpx:35 asl=abs:0E,absx:1E,imp:0A,zp:06,zpx:16 bcc=rel:90 bcs=rel:B0 beq=rel:F0 bit=abs:2C,zp:24 bmi=rel:30 bne=rel:D0 bpl=rel:10 brk=imm:00 bvc=rel:50 bvs=rel:70 clc=imp:18 cld=imp:D8 cli=imp:58 clv=imp:B8 cmp=abs:CD,absx:DD,absy:D9,imm:C9,indx:C1,indy:D1,zp:C5,zpx:D5 cpx=abs:EC,imm:E0,zp:E4 cpy=abs:CC,imm:C0,zp:C4 dec=abs:CE,absx:DE,zp:C6,zpx:D6 dex=imp:CA dey=imp:88 eor=abs:4D,absx:5D,absy:59,imm:49,indx:41,indy:51,zp:45,zpx:55 inc=abs:EE,absx:FE,zp:E6,zpx:F6 inx=imp:E8 iny=imp:C8 jmp=abs:4C,ind:6C jsr=abs:20 lda=abs:AD,absx:BD,absy:B9,imm:A9,indx:A1,indy:B1,zp:A5,zpx:B5 ldx=abs:AE,absy:BE,imm:A2,zp:A6,zpy:B6 ldy=abs:AC,absx:BC,imm:A0,zp:A4,zpx:B4 lsr=abs:4E,absx:5E,imp:4A,zp:46,zpx:56 nop=imp:EA ora=abs:0D,absx:1D,absy:19,imm:09,indx:01,indy:11,zp:05,zpx:15 pha=imp:48 php=imp:08 pla=imp:68 plp=imp:28 rol=abs:2E,absx:3E,imp:2A,zp:26,zpx:36 ror=abs:6E,absx:7E,imp:6A,zp:66,zpx:76 rti=imp:40 rts=imp:60 sbc=abs:ED,absx:FD,absy:F9,imm:E9,indx:E1,indy:F1,zp:E5,zpx:F5 sec=imp:38 sed=imp:F8 sei=imp:78 sta=abs:8D,absx:9D,absy:99,indx:81,indy:91,zp:85,zpx:95 stx=abs:8E,zp:86,zpy:96 sty=abs:8C,zp:84,zpx:94 tax=imp:AA tay=imp:A8 tsx=imp:BA txa=imp:8A txs=imp:9A tya=imp:98"
OPS = {}
for _ent in OPTABLE.split():
    _m, _modes = _ent.split('=')
    for _x in _modes.split(','):
        _mode, _op = _x.split(':')
        OPS[(_m, _mode)] = int(_op, 16)


def assemble_6502(text):
    sym = {}

    def ev(expr, final):
        e = expr.strip()
        if e[:1] == '<':
            v = ev(e[1:], final)
            return None if v is None else v & 0xFF
        if e[:1] == '>':
            v = ev(e[1:], final)
            return None if v is None else (v >> 8) & 0xFF
        e = re.sub(r'\$([0-9A-Fa-f]+)', lambda m: str(int(m.group(1), 16)), e)
        e = re.sub(r'%([01]+)', lambda m: str(int(m.group(1), 2)), e)
        unknown = []

        def rep(m):
            n = m.group(0)
            if n in sym:
                return str(sym[n])
            unknown.append(n)
            return '0'
        e = re.sub(r'[A-Za-z_][A-Za-z_0-9]*', rep, e)
        if unknown:
            if final:
                raise SystemExit('assembler: undefined symbol ' + unknown[0])
            return None
        if not re.match(r'^[0-9+\-*/() ]+$', e):
            raise SystemExit('assembler: cannot evaluate "%s"' % expr)
        return int(eval(e, {'__builtins__': {}}, {}))

    stmts = []
    for raw in text.splitlines():
        s = raw.split(';', 1)[0].strip()
        if s:
            stmts.append(s)
    sizes = {}
    out = bytearray()
    origin = None
    for final in (False, True):
        pc = None
        out = bytearray()
        for n, s in enumerate(stmts):
            m = re.match(r'^([A-Za-z_][A-Za-z_0-9]*)\s*=\s*(.+)$', s)
            if m:
                v = ev(m.group(2), final)            # may refer to a label defined later
                if v is not None:
                    sym[m.group(1)] = v
                continue
            m = re.match(r'^([A-Za-z_][A-Za-z_0-9]*):\s*(.*)$', s)
            if m:
                sym[m.group(1)] = pc
                s = m.group(2).strip()
                if not s:
                    continue
            parts = s.split(None, 1)
            op = parts[0].lower()
            arg = parts[1].strip() if len(parts) > 1 else ''
            if op in ('.index', '.mem'):
                continue
            if op == '.org':
                pc = origin = ev(arg, True)
                continue
            if op in ('.db', '.dw'):
                size = 1 if op == '.db' else 2
                for a in arg.split(','):
                    v = ev(a, final) or 0
                    out += (v & (0xFFFF if size == 2 else 0xFF)).to_bytes(size, 'little')
                    pc += size
                continue
            a = arg.replace(' ', '')
            al = a.lower()
            if a == '' or al == 'a':
                mode, expr = 'imp', None
            elif a[0] == '#':
                mode, expr = 'imm', a[1:]
            elif (op, 'rel') in OPS:
                mode, expr = 'rel', a
            elif al.endswith('),y'):
                mode, expr = 'indy', a[1:-3]
            elif al.endswith(',x)'):
                mode, expr = 'indx', a[1:-3]
            elif a[0] == '(':
                mode, expr = 'ind', a[1:-1]
            else:
                idx = ''
                if al.endswith(',x') or al.endswith(',y'):
                    idx, a = al[-1], a[:-2]
                expr = a
                if not final:
                    v = ev(a, False)
                    sizes[n] = 1 if (v is not None and v < 0x100 and (op, 'zp' + idx) in OPS) else 2
                mode = ('zp' if sizes[n] == 1 else 'abs') + idx
            if (op, mode) not in OPS:
                raise SystemExit('assembler: cannot assemble "%s"' % s)
            code = bytearray([OPS[(op, mode)]])
            if mode == 'rel':
                v = ev(expr, final)
                d = 0 if v is None else v - (pc + 2)
                if final and not -128 <= d <= 127:
                    raise SystemExit('assembler: branch out of range in "%s"' % s)
                code.append(d & 0xFF)
            elif mode != 'imp':
                v = ev(expr, final) or 0
                n_bytes = 2 if mode in ('abs', 'absx', 'absy', 'ind') else 1
                code += (v & (0xFFFF if n_bytes == 2 else 0xFF)).to_bytes(n_bytes, 'little')
            out += code
            pc += len(code)
    return origin, bytes(out)


# ------------------------------------------------------------------ embedded data (none of it is from the NES game)
def unpack(b64):
    return zlib.decompress(base64.b64decode(b64))

LAYER = unpack("""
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
""")           # SNES hardware layer, runs at $7E:0800
LAYER_SYM = {'ClearNT': 2475, 'MainLoop': 2572, 'VblankHook': 2655, 'SetDisplay': 2755, 'NewUpdateScreen': 2788, 'TitleRead': 3207, 'JoyStrobe': 3221, 'JoyRead': 3226, 'SoundHook': 3233, 'W_sta_15': 4587, 'W_sty_01': 4593, 'W_stx_00': 4603, 'W_sta_02x': 4613, 'W_sta_03x': 4623, 'W_stx_04': 4633, 'W_sty_05': 4643, 'W_sta_01': 4653, 'W_sta_00': 4663, 'W_sta_02': 4673, 'W_stx_15': 4683, 'W_sta_06': 4689, 'W_sta_05': 4699, 'W_sta_04': 4709, 'W_sta_0C': 4719, 'W_stx_0E': 4729, 'W_sta_0F': 4739, 'W_sta_08': 4749, 'W_stx_05': 4759, 'W_sty_0F': 4769}
MOVIE_FILES = [('BizState 1.0', '2\r\n'), ('BizVersion.txt', 'Version 2.10\r\n'), ('Header.txt', 'MovieVersion BizHawk v2.0\r\nAuthor default user\r\nCore BSNESv115+\r\nPlatform SNES\r\nemuVersion Version 2.10\r\nOriginalEmuVersion Version 2.10\r\nGameName Super Mario World (USA)\r\nSHA1 6B47BB75D16514B6A476AA0C73A683A2A4C18765\r\nBoardName LOROM-RAM#A\r\nrerecordCount 4227\r\n\r\n'), ('Comments.txt', '\r\n'), ('Subtitles.txt', '\r\n'), ('SyncSettings.json', '{"o":{"$type":"BizHawk.Emulation.Cores.Nintendo.BSNES.BsnesCore+SnesSyncSettings, BizHawk.Emulation.Cores","LeftPort":5,"RightPort":5,"LimitAnalogChangeSensitivity":true,"Entropy":1,"RegionOverride":0,"Hotfixes":true,"FastPPU":true,"FastDSP":true,"FastCoprocessors":true,"UseSGB2":true,"SatellaviewCartridge":0,"UseRealTime":true,"InitialTime":"2010-01-01T00:00:00"}}\r\n')]
LOG_BEFORE = unpack("""
eNrt3c1rG0cYB+B7IP9DIfcB74ckeovYHkp1CBICi9JDKG5aCEmwXNKC//hq1rtjWirlw2n6rvyU4qou9e/J652d2dnZ2R+/f/Pu
95ufnj5ZvX31w9Wf3z5bX+2vbm5fvH1/dX377MXFN8vbw5dd/rK5en31803/6ebldf9h+y5/7d6+f5P/ubr6pf/u+rdXv/Yfnucv
l/1/6r+fv3z3x831y4vyqSqf6vKpOQRXObjKwVUJrsbgqg+uhuBqCK7G4CoHVzm4ysFVDq5KcFWCqxJc3QfXObjOwXUJrsfgug+u
h+B6CK7H4DoH1zm4zsF1Dq5LcF2C6xJc3wc3ObjJwU0Jbsbgpg9uhuBmCG7G4CYHNzm4ycFNDm5KcFOCmxLc3Ae3ObjNwW0Jbsfg
tg9uh+B2CG7H4DYHtzm4zcFtDm5LcFuC2xLc3gfPcvAsB89K8GwMnvXBsyF4NgTPxuBZDp7l4FkOnuXgWQmeleBZCZ7dB89z8DwH
z0vwfAye98HzIXg+BM/H4HkOnufgeQ6e5+B5CZ6X4HkJnt8HL3LwIgcvSvBiDF70wYsheDEEL8bgRQ5e5OBFDl7k4EUJXpTgRQle
jMFPn9ymdPj773/9X9+goaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGh
oaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGh
oaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhOanZqM2/a5Z+U9oUDQ0NDQ0NDQ0NDQ0NDQ0NDQ0N
DQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ3N9DS7/C8rGhoaGhqaCWu2akNDQ0NDQ0NDcwaapdrQ0NA8Yk1aq43a
qI3aqI3aqI3aqI3aqI3aqM3Ua7MNtRqIxioyGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoa
GhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoa
GhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoa
GhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoa
GhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoa
GhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoamniapdrQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ
0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NA8
ds1abWhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaKahWaoNDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0N
DQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDc3X0uxSpPfd0dDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ
0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NA8cs1SbWhoaGhoaGhoaGhoaGhoaGhCz5jQ0Jj3o6GhoaGhoaGhoaGhMUdB
Q0Nzhpr8uXP2o6GhoaGhoaGhoaGhoaGhoaH56Peymk2ioaGhoaGhoUnWCtDQ0NDQ0NDQJM+W0dDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ
0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQfPXdlLeen6KhSef8FOAq0dDQ0DwuTf+2iDiaHQ0NzflqnItpzkWTaGhovuys
AE14jaOYxn0GGhoaGhoaGhqaNK23GtGc0iQaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhoaGhqafz5bpjY0NDQ0VoLTJGv2aWhoaGgm
rbGnFA0NjXMxDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NzUe/DYuG5hw0l2pDM22NNfv6cBoaGhoaGhoa
GhoaGhoaGhoaGhoaGhoa+ybR0Lh3R0NDQ0NDQ0NDQ0NDQ0NDY+01jacraGj0DDQ0NDQ0NDQ0NMmKF7WhoaGhoaGhoaGhCXXXw2+K
hoaGhobGHWgaGhoaGhoaoy0aGhoaGhoaM/s0NDQ0NDQ0NDQ0NDTJ8ww0NDQ0zsU0NDQ0NDQ0NDQ0NDQ0NDQ0NMnzUzQ0NDSe9aCh
oaGhSdaY0NDQJKs6aGhoaGhoaGhoaGhozKXT0JyLZun+FA0NDQ0NDQ0NDU3MK99EQ0ND81U0XRhNCqXZhdM4imloaGhoaGho/ttZ
ARoaGhpzojQ0NDR6Bhq9Jg0NDQ0NDQ0NzWPXJLX5kOY5DQ3NGWuc/WhoaGhoaGhoaGjcu6Oh+cIzbTSnNJdRNNvDit7nl6/vvp23
oNnebUFz/bE/erc/PIOV8s+4vkh18yDNZnv48jy9ThcpNQ/TpIOm/xPthx/6qbvxpH3/rzE0h5+0SeP/WD1Uk/9E9UNr0+W5rTi1
WQWpTT6Kw9VmHeW46Vt4pNp0cdpUina+6dI6TJu666cC1SbM+Wb8SZFqsw50Lg7Vprb68FO1cdwcrU2U882yjEQD1cb45shvahtn
fFM0YY6bQLXJ4cFqs45Tm2Dnmy7WteZqHao2cY6bQP3U/dWdPvxIbaKM/XJ4F6s2ca41I9VmmBVYx7kOv+sZwtQmzPgmxZrbuqtN
mH5qP7TwIH14ijS+CXatmQKNb0K1qaGfMl98rDZdqHm/L7WL0+Eu9sUZ3Z0f50TDrBXYxNH0c1vdKo4m0F5ky2DPlu0D/abGM1eg
NuV8M4XaDHMUcTTbLpCmny+OownVpiL1U7tgbSpF6hlSpDZlRDGdEcUmztlvXLUaqJ8K9EbLfaQdg1Owfir34XbHOHL2C3S+SfGe
9Vh5uuL4G3TjnG8Cjf2yJk7PcKcJdj0Vat5PCz8+2grUM/QrMwNdTyXzfpOY2zIuPjUujjT223gDy1TGxdtI8zfRZq8DXd1p4Vr4
9Fv4XgufyNzWPtjKhXBzW96tbm7LNcNZ3hHSpj64MtN9hom0KaN0bepzarPSpo61qU4/pU19Rm06/dTxNqWf0qY+p01F6qdCHTcb
+4lOZi492NnPcTOJs1+wezDbWDNtoVYDbd0RmspvqvOk24nzzdpRPI3zjZ5hKuebVaC7ZYHWCsR7CjDOWgFrISeyjmK5s47COgrr
KM77fOO4sVORnUPO+W5ZuB2ujNKPXt05biZwt+xu9/ZQq52DjbbsxnNi93Yt/Oi6rbURxQTuh28izbQF23Mh1BzFfrONtcOVK5ip
PDsfbSRqVsBc+vTHN6Hua8a662Gn6VP77LsjZE504rspx7oD3a2MtowoPn0HCE+PnnwTqtpM4X741t35KZxvdilaP+XKdxLHzT7a
b6qLtEO5N2l47u4c3uvhTRrx59KDzZjoNc0XT3++2DXDpI7iYG9E0KaOves4xH2GvwAXCzTL
""").decode()    # header + inputs up to and including the jump into the RAM writer
LOG_AFTER = unpack("""
eNqr0dOr0UMDAyXAy1Uz6ppR14y6ZtQ1o64Zdc2oa0ZdQ7FrovU98wpKS2J5uQBgP8fO
""").decode()      # what follows the payload
PRG_SHA256 = "5374abb64cfb9b5d961856c60166cedc55859164cf2b8867730e144fa2bdd594"
CHR_SHA256 = "6ae7ffd9795d670954b76c19706d4f355b53f49c38a1da14027faee2c9266f10"

# where the pieces sit in Super Mario World's RAM while they are being written (address, max length)
DATA_AREAS = [(0x7F0000, 0x8000), (0x7F9C7B, 0x2B85)]
LOADER_AT = 0x7F8300
HEADER_REPEAT = 12
IDLE_LINES = 2
SIGNATURE = bytes([0x3C, 0xC3])


def patch_program(prg):
    """Redirect the game's NES hardware accesses to the SNES layer."""
    prg = bytearray(prg)

    def put(addr, data):
        prg[addr - 0x8000:addr - 0x8000 + len(data)] = bytes(data)

    def call(op, name):
        a = LAYER_SYM[name]
        return [op, a & 0xFF, a >> 8]

    # every store to a sound register becomes a call that also records the write
    store = {0x8D: 'sta', 0x8E: 'stx', 0x8C: 'sty', 0x9D: 'sta'}
    for addr in [0x803E] + list(range(0xF2D0, 0xF8C5)):
        i = addr - 0x8000
        op, lo, hi = prg[i], prg[i + 1], prg[i + 2]
        if op in store and hi == 0x40 and (lo <= 0x0F or lo == 0x15):
            put(addr, call(0x20, 'W_%s_%02X%s' % (store[op], lo, 'x' if op == 0x9D else '')))
    for addr in (0x800D, 0x8012, 0x8142, 0x8155):       # waits on NES PPU status flags
        put(addr, [0xEA, 0xEA])
    put(0x8057, call(0x4C, 'MainLoop'))                 # idle loop -> vblank polling loop
    put(0x80B3, call(0x20, 'VblankHook'))               # sprite DMA
    put(0x80E1, call(0x20, 'SetDisplay'))               # display enable
    put(0x80E4, call(0x20, 'SoundHook'))                # sound engine call
    put(0x8719, call(0x20, 'TitleRead'))                # title layout read from graphics data
    put(0x8E26, call(0x20, 'ClearNT') + [0x4C, 0x44, 0x8E])   # name table clear
    put(0x8E5E, call(0x20, 'JoyStrobe'))
    put(0x8E63, call(0x20, 'JoyStrobe'))
    put(0x8E6D, call(0x20, 'JoyRead'))
    put(0x8EDD, call(0x4C, 'NewUpdateScreen'))          # VRAM buffer interpreter
    return bytes(prg)


def build_chunks(prg, chr_data):
    """Split layer + graphics + program over the RAM areas and make the loader that moves them into place."""
    stream = LAYER + chr_data + prg
    dests = [(0x7E0800, len(LAYER)), (0x7E6000, len(chr_data)), (0x7E8000, len(prg))]
    assert sum(n for _, n in DATA_AREAS) >= len(stream)
    ops, chunks = [], []
    pos = di = doff = 0
    for addr, size in DATA_AREAS:
        n = min(size, len(stream) - pos)
        if n <= 0:
            break
        chunks.append((addr, stream[pos:pos + n]))
        a, left = addr, n
        while left:
            m = min(left, dests[di][1] - doff)
            ops.append((a, dests[di][0] + doff, m))
            a += m
            left -= m
            doff += m
            if doff == dests[di][1]:
                di += 1
                doff = 0
        pos += n
    # loader: interrupts off, screen off, native mode, block moves, jump to the layer
    ld = bytearray.fromhex('78 E2 20 A9 00 8F 00 42 00 8F 0C 42 00 A9 80 8F 00 21 00 18 FB C2 30')
    for s, d, n in ops:
        ld += bytes([0xA2]) + struct.pack('<H', s & 0xFFFF) + bytes([0xA0]) + struct.pack('<H', d & 0xFFFF)
        ld += bytes([0xA9]) + struct.pack('<H', n - 1) + bytes([0x54, d >> 16, s >> 16])
    ld += bytes([0x5C, 0x00, 0x08, 0x7E])
    chunks.append((LOADER_AT, bytes(ld)))
    return sorted(chunks)


def input_lines(chunks):
    """Encode the chunks as 16 bytes of controller data per frame for the RAM writer."""
    n = 16
    frames = [bytes(n)] * IDLE_LINES
    for k, (addr, d) in enumerate(chunks):
        header = struct.pack('<HBH', addr & 0xFFFF, addr >> 16, len(d)) + b'\0' + SIGNATURE + bytes(8)
        frames += [header] * (HEADER_REPEAT if k == 0 else 1)
        d += bytes(-len(d) % n)
        assert d[6:8] != SIGNATURE
        frames += [d[i:i + n] for i in range(0, len(d), n)]
    frames.append(struct.pack('<HBH', LOADER_AT & 0xFFFF, LOADER_AT >> 16, 0xFFFF) + b'\0' + SIGNATURE + bytes(8))
    names = 'BYsSUDLRAXlr1234'
    order = {1: 0, 5: 2, 2: 4, 6: 6, 3: 8, 7: 10, 4: 12, 8: 14}     # controller column -> byte pair in the frame
    lines = []
    for fr in frames:
        cols = []
        for p in range(1, 9):
            w = fr[order[p]] | fr[order[p] + 1] << 8
            cols.append(''.join(names[i] if w >> (15 - i) & 1 else '.' for i in range(16)))
        lines.append('|..|' + '|'.join(cols) + '|')
    return lines


def main():
    if len(sys.argv) < 3:
        raise SystemExit(__doc__)
    asm_path, chr_path = sys.argv[1], sys.argv[2]
    out_path = sys.argv[3] if len(sys.argv) > 3 else 'SMW_SMB1.bk2'
    with open(asm_path, 'r', encoding='latin-1') as f:
        origin, prg = assemble_6502(f.read())
    with open(chr_path, 'rb') as f:
        chr_data = f.read()
    if len(chr_data) == 16 + 0x8000 + 0x2000 and chr_data[:4] == b'NES\x1a':
        chr_data = chr_data[-0x2000:]                 # an iNES file was given: only its graphics data is used
    if origin != 0x8000 or len(prg) != 0x8000 or hashlib.sha256(prg).hexdigest() != PRG_SHA256:
        raise SystemExit('The disassembly did not assemble to the expected program '
                         '(%d bytes).\nUse the unmodified SMBDIS.ASM by doppelganger.' % len(prg))
    if len(chr_data) != 0x2000 or hashlib.sha256(chr_data).hexdigest() != CHR_SHA256:
        raise SystemExit('The graphics file is not the expected one: it must be exactly the 8192 bytes '
                         'of character data\n(in an iNES file, the last 8192 bytes).')
    lines = input_lines(build_chunks(patch_program(prg), chr_data))
    log = LOG_BEFORE + ''.join(l + '\r\n' for l in lines) + LOG_AFTER
    with zipfile.ZipFile(out_path, 'w', zipfile.ZIP_DEFLATED) as z:
        for name, content in MOVIE_FILES:
            z.writestr(zipfile.ZipInfo(name, (2026, 1, 1, 0, 0, 0)), content.encode(), zipfile.ZIP_DEFLATED)
        z.writestr(zipfile.ZipInfo('Input Log.txt', (2026, 1, 1, 0, 0, 0)), log.encode(), zipfile.ZIP_DEFLATED)
    print('wrote %s (%d payload frames, %d input lines in total)' % (out_path, len(lines), log.count('\n') - 3))


if __name__ == '__main__':
    main()
