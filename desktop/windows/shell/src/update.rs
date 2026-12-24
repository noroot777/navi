// 自更新（对应 mac 的 Updater.swift 接 Sparkle 那一段）。检查、下载、验签、交给安装包这几步全在 tauri-plugin-updater
// 里：更新清单（latest.json）只是指路，下载下来的安装包要用编进壳的公钥（tauri.conf.json 的 plugins.updater.pubkey，
// 构建时取 desktop/windows/release.json）验 minisign 签名，签名里还绑着版本号（requireSignedVersion），验不过一律不装。
// 什么时候查、问不问、跳过哪一版由控制器定（launcher/updates.mjs）；这里只按它的话办，再把结果交回去：
//
//   控制器 → 壳  { type: "updateCheck", id }                 查一次
//   壳 → 控制器  { type: "updateResult", id, version?, notes?, error?, network? }   version 为空 = 已经是最新
//   控制器 → 壳  { type: "updateInstall", id, version }      装刚查到的那一版
//   壳 → 控制器  { type: "updateProgress", id, received, percent? }      收到字节就报（至多一秒一次），没有总长度就没有 percent
//                { type: "updateProgress", id, received: 0, retry }      连接断了，从头再下（第 retry 次）
//                { type: "updateProgress", id, installing: true }        下完了、验签装包，这之后取消不了
//                { type: "updateResult", id, error, network }            没装成（装成了壳直接退出，回不来）；network = 是没下下来
//   控制器 → 壳  { type: "updateCancel", id }                不下了（用户点了取消、或者控制器等过了头）
//   壳 → 控制器  { type: "updateCancelResult", id, outcome }  cancelled 收掉了 / installing 已经在装、取消不了 / gone 没有这一趟
//
// 「取消」和「下完去装」由这里裁决，同一把锁、按请求号认人（Download）：先到的那一个算数，另一个照着结果走。控制器
// 只凭 updateCancelResult 下结论，不凭「我发过取消」。控制器没了（stdin 断了）在下的那一趟也收掉，没人等它的结果。
//
// 连 GitHub 常常断在建连接、握手那一下：没下下来的先重试（RETRY_AFTER），每次换一条路（系统代理、环境变量里的代理，见
// route.rs），都不行才回 error。error 带着走的哪条路和整串原因（reqwest 自己那一句只说「发请求出错」，为什么在它的 source 里）。
//
// 每一步都有头：查一次每条路最多 25 秒（最多两条，控制器等 60 秒），下载（连重试在内）最多 15 分钟、最多 300 MB（安装包几十 MB，超了按坏了的源算），到了就断、
// 回一条 updateResult error，控制器那边放开状态、页面回来。
//
// 装的时候插件把安装包交给系统（/UPDATE /P /R：不再问、装完重新打开 Navi）就让壳退出。换的只是安装目录里的壳和
// 运行时发布源：服务跑在 %LOCALAPPDATA%\Navi\runtimes 下发布出来的那份里，安装包碰不到它，agent 也不归壳管；
// 新壳起来后由控制器按接管流程换到新运行时（launcher/handover.mjs）。
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::AppHandle;
use tauri_plugin_updater::{Error, Update, UpdaterExt};

use crate::controller::Shell;
use crate::route::Routes;

const CHECK_TIMEOUT: Duration = Duration::from_secs(25);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
/// 连上了却这么久没来一个字节，也算断了：换条路从头再下（控制器一分半没进展才收掉整趟）。
const READ_TIMEOUT: Duration = Duration::from_secs(30);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// 没下下来时隔多久再试；试完这几次还不行才算没下下来。
const RETRY_AFTER: [Duration; 3] = [Duration::from_secs(2), Duration::from_secs(5), Duration::from_secs(10)];
const MAX_BYTES: u64 = 300 * 1024 * 1024;
const BEAT: Duration = Duration::from_secs(1);

/// 查到、还没装的那一版。routes 和 update 里的客户端是同一份：换了路、重读了设置，下一次下载就照新的走。
pub struct Found {
  update: Update,
  routes: Arc<Routes>,
}

/// 在下（或在装）的那一趟。
pub struct Download {
  id: Value,
  installing: bool,
  handle: tauri::async_runtime::JoinHandle<()>,
}

/// 这份壳带没带更新源：没配公钥的构建（开发时的便携版）不查更新，菜单里也没有「检查更新…」。
pub fn configured(app: &AppHandle) -> bool {
  let updater = app.config().plugins.0.get("updater");
  let filled = |key: &str| updater.and_then(|config| config.get(key)).is_some_and(|value| match value {
    Value::String(text) => !text.trim().is_empty(),
    Value::Array(items) => !items.is_empty(),
    _ => false,
  });
  filled("pubkey") && filled("endpoints")
}

pub fn check(app: &AppHandle, shell: &Arc<Shell>, id: Value) {
  let (app, shell) = (app.clone(), shell.clone());
  tauri::async_runtime::spawn(async move {
    let routes = Arc::new(Routes::detect());
    let mut failures = Vec::new();
    let found = loop {
      let result = check_once(&app, &routes).await;
      let Err(error) = &result else { break result };
      failures.push(format!("{}：{}", routes.name(), explain(error)));
      if !is_network(error) || failures.len() >= routes.len() { break result; }
      routes.next();
    };
    let reply = match found {
      Ok(Some(update)) => {
        let reply = json!({ "type": "updateResult", "id": id, "version": update.version, "notes": update.body, "current": update.current_version });
        *shell.update.lock().unwrap() = Some(Found { update, routes });
        reply
      }
      Ok(None) => json!({ "type": "updateResult", "id": id, "version": null }),
      Err(error) => json!({ "type": "updateResult", "id": id, "error": failures.join("；"), "network": is_network(&error) }),
    };
    shell.send(reply);
  });
}

async fn check_once(app: &AppHandle, routes: &Arc<Routes>) -> Result<Option<Update>, Error> {
  let routes = routes.clone();
  // 走哪条路、建连接和读的时限跟着查到的那一版走，下载时也用它们（Update 带着同一份 configure_client）。
  let builder = app.updater_builder().timeout(CHECK_TIMEOUT).configure_client(move |client| routes.apply(client).connect_timeout(CONNECT_TIMEOUT).read_timeout(READ_TIMEOUT));
  builder.build()?.check().await
}

/// 错在网络上（连不上、断了、对方答了个错误状态），不是包本身有问题：值得再试、也值得换条路下。
/// 对方答了错误状态（限流的 429、代理的 502），下载时插件报 Network，查清单时报的是 ReleaseNotFound。
fn is_network(error: &Error) -> bool {
  matches!(error, Error::Reqwest(_) | Error::Network(_) | Error::ReleaseNotFound)
}

/// 这个错连同它的来由，一层接一层。
fn explain(error: &Error) -> String {
  let mut text = error.to_string();
  let mut source = std::error::Error::source(error);
  while let Some(cause) = source {
    let cause_text = cause.to_string();
    if !text.ends_with(&cause_text) {
      text.push_str("：");
      text.push_str(&cause_text);
    }
    source = cause.source();
  }
  text
}

pub fn install(shell: &Arc<Shell>, id: Value, version: &str) {
  // 留着不取走：没下下来用户点「再试一次」，还是装这一版。
  let pending = shell.update.lock().unwrap().as_ref().filter(|found| found.update.version == version).map(|found| (found.update.clone(), found.routes.clone()));
  let Some((mut update, routes)) = pending else {
    return shell.send(json!({ "type": "updateResult", "id": id, "error": format!("没有待装的 {version}，先检查一次更新。") }));
  };
  // 锁一直攥到登记好这一趟：worker 下完来认人时，登记一定已经在了。
  let mut slot = shell.download.lock().unwrap();
  if slot.is_some() {
    return shell.send(json!({ "type": "updateResult", "id": id, "error": "上一次更新还在下载或安装" }));
  }
  let (worker, mine) = (shell.clone(), id.clone());
  let handle = tauri::async_runtime::spawn(async move {
    let deadline = Instant::now() + DOWNLOAD_TIMEOUT;
    let mut failures = Vec::new();
    let mut retries = RETRY_AFTER.iter().enumerate();
    let downloaded = loop {
      routes.refresh();
      update.timeout = Some(deadline.saturating_duration_since(Instant::now()));
      let result = update.download(progress(&worker, &mine), || {}).await;
      if !result.as_ref().is_err_and(is_network) { break result; }
      failures.push(format!("{}：{}", routes.name(), explain(result.as_ref().err().unwrap())));
      routes.next();
      let Some((index, after)) = retries.next().filter(|(_, after)| Instant::now() + **after < deadline) else { break result };
      worker.send(json!({ "type": "updateProgress", "id": mine, "received": 0, "retry": index + 1 }));
      tokio::time::sleep(*after).await;
    };
    let failed = {
      let mut slot = worker.download.lock().unwrap();
      // 这一趟已经不归自己了（取消、超限在先）：那边回过话了，不装。
      if !slot.as_ref().is_some_and(|download| download.id == mine) {
        return;
      }
      match downloaded {
        Ok(bytes) if bytes.len() as u64 > MAX_BYTES => Err((format!("安装包超过 {} MB，没装。", MAX_BYTES / 1024 / 1024), false)),
        Ok(bytes) => {
          slot.as_mut().unwrap().installing = true;
          Ok(bytes)
        }
        Err(error) if is_network(&error) => Err((failures.join("；"), true)),
        Err(error) => Err((explain(&error), false)),
      }
    };
    let (error, network) = match failed {
      Ok(bytes) => {
        worker.send(json!({ "type": "updateProgress", "id": mine, "installing": true }));
        // 装成了走不到下面：Windows 上插件把安装包交出去之后直接退出这个进程（控制器的 stdin 随之断开，它也退出）。
        (update.install(bytes).err().map_or_else(|| "安装包交给系统了，但这个进程没有退出".to_string(), |error| explain(&error)), false)
      }
      Err(failure) => failure,
    };
    worker.download.lock().unwrap().take();
    worker.send(json!({ "type": "updateResult", "id": mine, "error": error, "network": network }));
  });
  *slot = Some(Download { id, installing: false, handle });
}

/// 一次下载收到字节时怎么报（重试从头计）。
fn progress(shell: &Arc<Shell>, id: &Value) -> impl FnMut(usize, Option<u64>) {
  let (shell, id) = (shell.clone(), id.clone());
  let (mut received, mut reported, mut beat) = (0u64, -1i64, Instant::now() - BEAT);
  move |chunk: usize, total: Option<u64>| {
    received += chunk as u64;
    if received > MAX_BYTES || total.is_some_and(|total| total > MAX_BYTES) {
      // 下一次等网络的时候这一趟就被收掉，不会走到装那一步。
      return refuse(&shell, &id, &format!("安装包超过 {} MB，不像是 Navi 的安装包，没下完就停了。", MAX_BYTES / 1024 / 1024));
    }
    let percent = total.filter(|total| *total > 0).map(|total| (received * 100 / total) as i64);
    // 心跳按收到的字节算，百分比只是给人看的：没有总长度、或者涨得慢，也照样一秒报一次。
    if beat.elapsed() >= BEAT || percent.is_some_and(|percent| percent >= reported + 5) {
      beat = Instant::now();
      if let Some(percent) = percent { reported = percent; }
      shell.send(json!({ "type": "updateProgress", "id": id, "received": received, "percent": percent }));
    }
  }
}

/// 控制器要取消请求号是 id 的那一趟：还在下就收掉，已经在装就说取消不了。结果回给控制器。
pub fn cancel(shell: &Arc<Shell>, id: Value) {
  let outcome = {
    let mut slot = shell.download.lock().unwrap();
    match slot.as_ref() {
      Some(download) if download.id == id && download.installing => "installing",
      Some(download) if download.id == id => {
        slot.take().unwrap().handle.abort();
        "cancelled"
      }
      _ => "gone",
    }
  };
  shell.send(json!({ "type": "updateCancelResult", "id": id, "outcome": outcome }));
}

/// 超了上限：还在下就收掉，替它回一条 updateResult error。
fn refuse(shell: &Arc<Shell>, id: &Value, why: &str) {
  let mut slot = shell.download.lock().unwrap();
  if !slot.as_ref().is_some_and(|download| &download.id == id && !download.installing) {
    return;
  }
  slot.take().unwrap().handle.abort();
  drop(slot);
  shell.send(json!({ "type": "updateResult", "id": id, "error": why }));
}

/// 控制器没了：在下的那一趟没人等结果了，收掉（已经在装的随它装完、壳退出）。
pub fn abandon(shell: &Arc<Shell>) {
  let mut slot = shell.download.lock().unwrap();
  if slot.as_ref().is_some_and(|download| !download.installing) {
    slot.take().unwrap().handle.abort();
  }
}
