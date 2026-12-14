"""Render stable-root adoption without modifying proxy or security directives."""
import re

TOKENS = re.compile(rb'''\#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[{};]|(?:\\.|[^\s{};'"#\\])+''')
FINGERPRINT = rb'^/assets/[A-Za-z0-9_-]+-[A-Za-z0-9_-]{8}\.(js|css)$'


def render(raw, old, live, retained, compression):
    def need(condition):
        if not condition:
            raise RuntimeError("UNREVIEWED_NGINX_LAYOUT")
    need(b"\0" not in raw and len(raw) < 256_000)
    for path in (old, live, retained):
        need(re.fullmatch(rb"/[A-Za-z0-9_./-]+", path) and b".." not in path.split(b"/"))
    root, stack, words, pending = [], [], [], 0
    children = root
    for m in TOKENS.finditer(raw):
        need(not raw[pending:m.start()].strip())
        pending = m.end()
        word = m[0]
        if word.startswith(b"#"):
            continue
        if word in (b"{", b";"):
            need(bool(words))
            node = ([w[0] for w in words], words[0].start(), m.start(), [])
            children.append(node)
            if word == b"{":
                stack.append(children)
                children = node[3]
            words = []
        elif word == b"}":
            need(not words and bool(stack))
            children = stack.pop()
        else:
            words.append(m)
    need(not stack and not words and not raw[pending:].strip())
    candidates = [(server, directive) for server in root if server[0] == [b"server"]
                  for directive in server[3] if directive[0] == [b"root", old]]
    need(len(candidates) == 1)
    server, directive = candidates[0]
    direct = server[3]
    need(any(n[0][0] == b"server_name" for n in direct))
    need(not any(n[0][0] == b"open_file_cache" or
                 (n[0][0] == b"include" and n[0] != [b"include", b"/etc/letsencrypt/options-ssl-nginx.conf"])
                 for n in direct))
    locations = [n for n in direct if n[0][0] == b"location"]
    need(not any(n[0][-1] in (b"@pf_chain_retained", b"/assets")
                 or (len(n[0]) > 2 and n[0][1] in (b"~", b"~*")) for n in locations))
    asset_routes = [n for n in locations if n[0][-1] == b"/assets/"]
    need(len(asset_routes) <= 1)
    asset_edit = None
    if asset_routes:
        asset = asset_routes[0]
        need(asset[0] in ([b"location", b"/assets/"], [b"location", b"^~", b"/assets/"]))
        need(all(n[0][0] in (b"expires", b"try_files") and not n[3] for n in asset[3]))
        closing = raw.find(b"}", max([asset[2], *[n[2] for n in asset[3]]]) + 1)
        need(closing >= 0 and re.fullmatch(rb"\s*[^{}]*", raw[asset[2]+1:closing]))
        asset_edit = (asset[1], closing + 1)
    common = b"".join(b"        " + line.strip() + b"\n" for line in compression.splitlines()
                      if line.strip() and not line.lstrip().startswith(b"#"))
    need(all(re.fullmatch(rb"gzip(?:_[a-z]+)* [^{};]+;", line.strip())
             for line in common.splitlines()))

    inserts = {}
    for name in (b"/", b"/index.html", b"/sw.js", b"/manifest.webmanifest"):
        headers = [b"location", name] if name == b"/" else [b"location", b"=", name]
        matches = [n for n in locations if n[0] == headers or (name != b"/" and n[0] == [b"location", name])]
        need(len(matches) <= 1 and (name != b"/" or matches))
        if matches:
            node = matches[0]
            need(not any(n[0][0] in (b"include", b"proxy_pass", b"alias") or n[0][0].startswith(b"gzip")
                         for n in node[3]))
            expires = [] if any(n[0][0] == b"expires" or n[0][:2] == [b"add_header", b"Cache-Control"]
                                for n in node[3]) else [b"        expires -1;\n"]
            inserts[node[2] + 1] = b"\n" + common + b"".join(expires)
        else:
            inserts.setdefault(server[2] + 1, b"\n")
            inserts[server[2] + 1] += (b"    location = " + name + b" {\n" + common +
                                        b"        expires -1;\n        try_files $uri =404;\n    }\n")

    # Named fallback only receives normalized /assets/ requests from try_files.
    # A separate map varies expiry by signed content-addressed filenames.
    assets = (b"location ^~ /assets/ {\n" + common +
              b"        expires $pf_chain_asset_expiry;\n        try_files $uri @pf_chain_retained;\n    }")
    block = (b"    open_file_cache off;\n" +
             (b"    " + assets + b"\n" if not asset_edit else b"") +
             b"    location @pf_chain_retained {\n        root " + retained + b";\n" + common +
             b"        expires $pf_chain_asset_expiry;\n        try_files $uri =404;\n    }\n")
    inserts[server[2] + 1] = inserts.get(server[2] + 1, b"\n") + block
    start, end = directive[1:3]
    edits = [(x, x, y) for x, y in inserts.items()] + [(start, end, b"root " + live)]
    if asset_edit:
        edits.append((*asset_edit, assets))
    for start, end, value in sorted(edits, reverse=True):
        raw = raw[:start] + value + raw[end:]
    return (b"map $uri $pf_chain_asset_expiry {\n    default -1;\n    \"~" + FINGERPRINT +
            b"\" 365d;\n}\n" + raw)
