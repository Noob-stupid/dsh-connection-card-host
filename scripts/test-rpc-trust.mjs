/**
 * **Host 信任栅栏**的回归测试（issue #1：Tailscale 下 403）✓
 *
 * ## 修了什么
 *
 * 原先只认 loopback 四个名字 ✗ ⇒ 通过 **Tailscale HTTPS 域名**打开 DSH 时，
 * 同源请求的 Host 就是那个域名 ⇒ 一律 403 ⇒ 面板打不开 ✓。
 * 现在：**loopback ∪ 本机发布的 Tailscale 名 ∪ 显式白名单** ✓
 * —— 来源是**本机状态文件** ✓，不是请求头 ✗（否则 DNS rebinding 就破了 ✓）。
 *
 * ## 纪律没放松（每一条都必须还成立 ✓）
 *
 *   · 随便一个域名（evil.com）⇒ 仍然拒 ✓
 *   · `sec-fetch-site: cross-site` ⇒ 仍然拒 ✓
 *   · 有 Origin 但不同源 ⇒ 仍然拒 ✓（这正是防 DNS rebinding 的那一条 ✓）
 *
 * 跑法：node scripts/test-rpc-trust.mjs
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { isTrustedRequest, readTrustedHostnames } from '../lib/adapter/rpc-bridge.js'

let pass = 0
let fail = 0
const ok = (c, l) => (c ? pass++ : (fail++, console.log(`  ❌ ${l}`)))

console.log('── ① 回归：loopback 照旧放行 ✓')

{
  ok(isTrustedRequest({ host: 'localhost:3000' }), 'localhost ✓')
  ok(isTrustedRequest({ host: '127.0.0.1:8080' }), '127.0.0.1 ✓')
  ok(isTrustedRequest({ host: '[::1]:8080' }), '[::1] ✓')
  ok(isTrustedRequest({ host: 'localhost:3000', origin: 'http://localhost:3000' }), '同源 localhost ✓')
}

console.log('── ② 新行为：本机发布的 Tailscale 名放行 ✓')

{
  const extra = ['mybox.tail1234.ts.net']
  ok(isTrustedRequest({ host: 'mybox.tail1234.ts.net' }, extra), 'Tailscale 名 ⇒ 放行 ✓（原先 403 ✗）')
  ok(
    isTrustedRequest({ host: 'mybox.tail1234.ts.net', origin: 'https://mybox.tail1234.ts.net' }, extra),
    'Tailscale 名 + 同源 https Origin ✓',
  )
  ok(!isTrustedRequest({ host: 'mybox.tail1234.ts.net' }, []), '不在名单里 ⇒ 仍拒 ✓（名单是唯一入口 ✓）')
}

console.log('── ③ 负控：别的域名仍然拒 ✓（放行范围没有变大到"谁都可以"）')

{
  const extra = ['mybox.tail1234.ts.net']
  ok(!isTrustedRequest({ host: 'evil.com' }, extra), 'evil.com ✗')
  ok(!isTrustedRequest({ host: 'evil.ts.net' }, extra), '另一个 ts.net 名 ✗（必须是**本机发布的那个** ✓）')
  ok(!isTrustedRequest({ host: 'mybox.tail1234.ts.net.evil.com' }, extra), '后缀伪装 ✗')
  ok(!isTrustedRequest({}, extra), '没有 Host ✗')
  ok(!isTrustedRequest({ host: '' }, extra), '空 Host ✗')
}

console.log('── ④ 跨站 / 不同源仍然拒 ✓')

{
  const extra = ['mybox.tail1234.ts.net']
  ok(
    !isTrustedRequest({ host: 'mybox.tail1234.ts.net', 'sec-fetch-site': 'cross-site' }, extra),
    'cross-site ⇒ 拒 ✓（即使 Host 合法 ✓）',
  )
  ok(
    !isTrustedRequest({ host: 'mybox.tail1234.ts.net', origin: 'https://evil.com' }, extra),
    'Host 合法但 Origin 不同源 ⇒ 拒 ✓（反 DNS rebinding 的那条 ✓）',
  )
  ok(
    !isTrustedRequest({ host: 'localhost:3000', origin: 'http://localhost:3001' }, []),
    '端口不同 ⇒ 不同源 ⇒ 拒 ✓',
  )
  ok(
    isTrustedRequest({ host: 'localhost:3000', 'sec-fetch-site': 'same-origin' }, []),
    'same-origin ⇒ 放行 ✓',
  )
  ok(isTrustedRequest({ host: 'localhost:3000', 'sec-fetch-site': 'none' }, []), 'none ⇒ 放行 ✓')
}

console.log('── ⑤ 从本机状态文件读「可信名」✓（tailscale.json 形状未知 ⇒ 递归挖 ✓）')

{
  const dir = mkdtempSync(join(tmpdir(), 'ccr-trust-'))
  try {
    mkdirSync(join(dir, 'connection-cards'), { recursive: true })
    writeFileSync(
      join(dir, 'tailscale.json'),
      JSON.stringify({
        Self: { DNSName: 'Box.Tailnet.ts.net.' },
        hostname: 'plain-name.ts.net',
        url: 'https://url-form.ts.net/some/path',
        version: '1.0.0',
      }),
    )
    const hosts = readTrustedHostnames(dir)
    ok(hosts.includes('box.tailnet.ts.net'), '嵌套 DNSName（带尾点）⇒ 归一成小写无尾点 ✓')
    ok(hosts.includes('plain-name.ts.net'), '裸主机名字段 ✓')
    ok(hosts.includes('url-form.ts.net'), 'URL 形态 ⇒ 取 hostname ✓')
    ok(!hosts.includes('1.0.0'), '全数字的（像版本号）不算主机名 ✓')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

console.log('── ⑥ 显式白名单文件也可以 ✓（trusted-hosts.json）')

{
  const dir = mkdtempSync(join(tmpdir(), 'ccr-trust2-'))
  try {
    mkdirSync(join(dir, 'connection-cards'), { recursive: true })
    writeFileSync(join(dir, 'connection-cards', 'trusted-hosts.json'), JSON.stringify(['d.example.com']))
    ok(readTrustedHostnames(dir).includes('d.example.com'), '数组形态 ✓')

    writeFileSync(
      join(dir, 'connection-cards', 'trusted-hosts.json'),
      JSON.stringify({ hosts: ['e.example.com'] }),
    )
    ok(readTrustedHostnames(dir).includes('e.example.com'), '{hosts:[…]} 形态 ✓')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

console.log('')
if (fail === 0) {
  console.log(`═══ 结果：${pass} 通过 / 0 失败 ═══`)
  process.exit(0)
} else {
  console.log(`═══ 结果：${pass} 通过 / ${fail} 失败 ═══`)
  process.exit(1)
}
