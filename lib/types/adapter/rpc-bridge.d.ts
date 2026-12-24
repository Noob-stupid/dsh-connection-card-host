import type { Context } from '@deepseek-ai/cordis';
import type { ConnectionCardHostService } from './stable-api.js';
/**
 * **除 loopback 之外，还可信的 Host 名**（issue #1：Tailscale 下 403）✓
 *
 * ## 背景
 *
 * 原来的围栏只认 loopback 四个名字 ✗ —— 而 DSH 可以**通过 Tailscale 的 HTTPS 域名**打开 ✓
 * （profile 把发布名写在 `~/.dsh/tailscale.json` ✓）。那时页面同源请求的 Host 就是那个域名 ✗
 * ⇒ 一律 403 ✓ ⇒ 面板在 Tailscale 下打不开 ✓。
 *
 * ## 来源必须是**本机状态**，而不是请求头 ✓
 *
 *   · `$DSH_HOME/tailscale.json` —— DSH 自己发布的 Tailscale 名 ✓
 *   · `$DSH_HOME/connection-cards/trusted-hosts.json` —— 用户显式白名单 ✓（数组，或 `{ hosts: [...] }` ✓）
 *
 * ⚠️ **绝不能**"信任请求里的 Host 因为它是同源的" ✗ —— 那正是 DNS rebinding 要防的 ✓
 * （攻击者的域名解析到 127.0.0.1 ⇒ Host 就是攻击者的域名 ✗）。
 * 这里放行的只是**用户自己机器上已有的名字** ✓。
 */
export declare function readTrustedHostnames(dshHome: string): string[];
export declare function trustedHostnames(dshHome: string): string[];
/** 信任判定的输入（只取我们看的那三个头 ✓）—— 纯函数，可测 ✓。 */
export interface TrustHeaders {
    host?: string;
    origin?: string;
    'sec-fetch-site'?: string;
}
/**
 * 纯函数版的信任判定 ✓（导出供测试 ✓）。
 *
 * 规则（顺序不变 ✓，只是 Host 的允许集合扩大了 ✓）：
 *   1. 必须有 Host ✓
 *   2. Host 的 hostname ∈ loopback ∪ extraHosts ✓
 *   3. `sec-fetch-site: cross-site` ⇒ 拒绝 ✓
 *   4. 有 Origin ⇒ 必须与 Host **同源**（`URL.host` 相同 ✓）
 */
export declare function isTrustedRequest(headers: TrustHeaders, extraHosts?: readonly string[]): boolean;
export interface RpcBridgeOptions {
    /** 日志（缺省 console）。 */
    logger?: {
        info?(msg: string): void;
        warn?(msg: string): void;
    };
    /** 审计/诊断落盘（可选）。 */
    audit?(msg: string): void;
    /** 浏览器半的诊断上报落盘（可选）。 */
    clientLog?(msg: string): void;
}
/**
 * 在 webServer 上注册 RPC 路由。
 *
 * 需要调用方 ctx 已注入 `webServer`；否则返回 undefined。
 *
 * @returns 注销函数；webServer 不可用时返回 undefined。
 */
export declare function registerRpcBridge(ctx: Context, service: ConnectionCardHostService, options?: RpcBridgeOptions): (() => void) | undefined;
