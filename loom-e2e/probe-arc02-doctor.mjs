/**
 * Probe: doctor 的「压缩后端」一行，等级只跟**原因**走，不跟「有没有压缩」走。
 *
 * 背景：`arc02Report` 原来把 `none` 一刀切成两半——「配置关掉」是 `·`，
 * 其余全是 `✗`。`unsupported-host` 掉进了后者，于是**一个完全健康的库**，
 * 只要宿主没有 `provide/effect`（测试替身、或没装这套服务的宿主），体检结论
 * 就是「发现 1 处问题」。0.2.79 起 CI 的三个探针（doctor-tz / stray-due /
 * degrade-notice）一起红在这个假故障上。
 *
 * 但降级不能一刀切。五个原因必须落在四个不同的位置上：
 *
 *   unsupported-host  宿主没有接口，插件没有可补救动作     → info
 *   pending-register  注册排在下一拍，槽位空是正常的       → info，且不能说成已接管
 *   disabled / archive-off / take-over-off  说好不提供     → info
 *   register-failed   接口给了、我们调用了、调用失败       → bad
 *   登记 loom-arc02 而槽位里已经不是我们                   → bad（静默失去压缩）
 *
 * 最后一条是这张表存在的理由：如果「有人在做压缩」就一律报 info，那本插件被
 * 顶掉之后，用户会以为压缩还是我们那套「只卸载可逐字取回区间」的实现。
 *
 * 假宿主的 `provide` 只在传了 `services` / `provideFails` 时才存在（见
 * harness.mjs 的注释），所以这里能同时覆盖「没有接口」和「接口在但失败」。
 *
 *   node loom-e2e/probe-arc02-doctor.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLoom } from './harness.mjs';

let passed = 0;
let failed = 0;
const check = (label, ok, detail = '') => {
  if (ok) {
    passed += 1;
    console.log(`  ok   ${label}${detail === '' ? '' : ` — ${detail}`}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${label}${detail === '' ? '' : ` — ${detail}`}`);
  }
};

/** doctor 里「压缩后端」那一行的原文（含等级符号）。 */
const line = (text) => text.split('\n').find((row) => row.includes('压缩后端')) ?? '';
/** 「结论：……」那一行。 */
const verdict = (text) => text.split('\n').find((row) => row.startsWith('结论：')) ?? '';
const clean = (text) => verdict(text).includes('未发现故障');

/** 只用来让 `arc02Describe` 认成官方 basic：它只认类名里的 Basic。 */
class FakeCompactionBasic {
  name = 'basic';
}

const root = mkdtempSync(join(tmpdir(), 'loom-arc02doc-'));
let seq = 0;
const fresh = () => join(root, `db-${++seq}.db`);

/**
 * 立刻问一次医生（不给注册的 0 ms 定时器任何机会）。
 *
 * `setTimeout(fn, 0)` 是宏任务，而工具调用只走微任务，所以这里的 doctor 看到
 * 的就是「排期已写、回调未跑」那一拍。
 */
async function doctorNow(loom) {
  return String(await loom.call('memory_doctor', {}, 's1'));
}

try {
  // ── 1. 宿主没有 provide/effect：不是故障 ────────────────────────────
  console.log('\n[1] 宿主没有 provide/effect');
  {
    const loom = createLoom({ dbPath: fresh() });
    // 先确认这条路真的是 unsupported-host：假宿主默认没有 provide。
    check('假宿主确实没有 provide', typeof loom.shared !== 'undefined' && loom.settings.arc02.enabled === true);
    const report = String(await loom.call('memory_doctor', {}, 's1'));
    const row = line(report);
    check('压缩后端那行是提示，不是故障', row.startsWith('· 压缩后端'), row.trim());
    check('说清了原因是没有接口', row.includes('provide/effect'), row.trim());
    check('明确写了这不是插件故障', row.includes('不是插件故障'), row.trim());
    check('健康库结论是「未发现故障」', clean(report), verdict(report));
    check('没有把「按 docs/arc02 恢复」这种误导性下一步塞进结论', !report.includes('docs/arc02.md 第 5 节'), verdict(report));
    loom.dispose();
  }

  // ── 2. 宿主没有接口，但配置说了不要：仍是提示（不能因为降级就变 ok）──
  console.log('\n[2] 配置关掉时照旧是「说好不提供」');
  {
    const loom = createLoom({ dbPath: fresh(), config: { arc02: { enabled: false } } });
    const row = line(String(await loom.call('memory_doctor', {}, 's1')));
    check('仍是提示行', row.startsWith('· 压缩后端'), row.trim());
    check('原因写的是配置而不是宿主', row.includes('arc02.enabled=false'), row.trim());
    loom.dispose();
  }

  // ── 3. 槽位被别人占着：提示，不是故障 ──────────────────────────────
  console.log('\n[3] 槽位里已经有官方 basic');
  {
    const loom = createLoom({ dbPath: fresh(), services: { compaction: new FakeCompactionBasic() } });
    await loom.settle(2);
    const report = String(await loom.call('memory_doctor', {}, 's1'));
    const row = line(report);
    check('报的是「被占用、未接管」', row.startsWith('· 压缩后端') && row.includes('official-basic'), row.trim());
    check('没有说成本插件接管', !row.includes('loom-arc02'), row.trim());
    check('结论仍是「未发现故障」', clean(report), verdict(report));
    loom.dispose();
  }

  // ── 4. 排期已写、回调未跑：info，且不能说成已接管 ──────────────────
  console.log('\n[4] pending-register（注册排在下一拍）');
  {
    const loom = createLoom({ dbPath: fresh(), services: {} });
    const report = await doctorNow(loom);
    const row = line(report);
    // 这一条有时序性：万一宿主那拍已经跑完，就是 loom-arc02/ok，那也是对的。
    // 两种都接受，但**只接受这两种**——报 `✗` 说明把「还没跑」当成了失败。
    const pending = row.includes('注册已排期');
    const registered = row.startsWith('✓ 压缩后端') && row.includes('loom-arc02');
    check('没有把「还没跑」报成故障', !row.startsWith('✗'), row.trim());
    check('要么是排期中、要么已经接管', pending || registered, row.trim());
    if (pending) check('排期中不说成已接管', !row.includes('loom-arc02'), row.trim());
    check('结论仍是「未发现故障」', clean(report), verdict(report));
    loom.dispose();
  }

  // ── 5. 接口在、注册抛错：真故障 ───────────────────────────────────
  console.log('\n[5] register-failed（宿主接口在，调用抛错）');
  {
    const loom = createLoom({ dbPath: fresh(), provideFails: 'slot is frozen' });
    await loom.settle(2);
    const report = String(await loom.call('memory_doctor', {}, 's1'));
    const row = line(report);
    check('压缩后端那行是故障', row.startsWith('✗ 压缩后端'), row.trim());
    check('带上了真实错误原文', row.includes('slot is frozen'), row.trim());
    check('结论是「发现 1 处问题」', verdict(report).includes('发现 1 处问题'), verdict(report));
    check('下一步指向注册失败，而不是「配置是不是关了」', report.includes('注册调用抛错'), verdict(report));
    loom.dispose();
  }

  // ── 6. 接管之后槽位被顶掉：故障（静默失去压缩）───────────────────
  console.log('\n[6] 登记 loom-arc02，槽位却不是我们了');
  {
    const loom = createLoom({ dbPath: fresh(), services: {} });
    await loom.settle(4);
    const before = line(String(await loom.call('memory_doctor', {}, 's1')));
    check('先确认真的接管了', before.startsWith('✓ 压缩后端') && before.includes('loom-arc02'), before.trim());
    // 模拟后加载的插件把槽位顶掉：直接改假宿主的槽位，走的是 doctor 现查那条路。
    loom.services.set('compaction', new FakeCompactionBasic());
    const report = String(await loom.call('memory_doctor', {}, 's1'));
    const row = line(report);
    check('报成故障，不是「别人在做所以没事」', row.startsWith('✗ 压缩后端'), row.trim());
    check('说清了登记值与现状不一致', row.includes('loom-arc02') && row.includes('接管已失效'), row.trim());
    check('结论是「发现 1 处问题」', verdict(report).includes('发现 1 处问题'), verdict(report));
    loom.dispose();
  }
} catch (error) {
  failed += 1;
  console.log(`  FAIL 探针自身抛错 — ${String(error?.stack ?? error).split('\n')[0]}`);
} finally {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {}
  console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}（${passed} 项断言）`);
  process.exitCode = failed === 0 ? 0 : 1;
}
