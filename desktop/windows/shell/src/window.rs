// 唯一的主窗口（对应 mac 的 BrowserWindowController 里画的那一半）：一个铺满的 WebView2，有时载着 navi 的页面，
// 有时是壳自己的那一屏（ui/index.html：正在启动、端口被占、首启……）。画哪一屏、载哪个地址都由控制器定。
//
// 和页面的约定照 mac 的 WindowChrome：没有系统标题栏，窗口按钮由 PAGE_SCRIPT（src/page.js）画在页面左上角；页面写在
// <html data-window-size="setup|work"> 上的那一屏要多大的窗、脚本没载成，经 `page_report` 交回来（页面内换了地址也报）；
// 不认这套约定的文档（没有 navi-window-chrome 那行 meta）读完 <head> 报 titlebar，换回系统标题栏。
// 页面那一份能调的只有 `page_report` 和 `page_notify`（弹系统通知，src/notify.rs）：权限在载页面时按窗口专用端口现加
// （ensure_page_capability），本地那一屏的按钮它碰不到。
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use serde_json::{json, Value};
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, PhysicalSize, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult};

use crate::controller::{self, Shell};
use crate::{health, paths};

pub const LOCAL_HOST: &str = "tauri.localhost";
const SETUP: (f64, f64) = (980.0, 660.0);
const WORK: (f64, f64) = (1440.0, 900.0);

#[derive(Default)]
pub struct Page {
  /// 页面认的是哪一份服务（实例号已经作为 cookie 交给页面）；None = 不认人（连的是别处的 navi）。
  pub bound: Option<String>,
  /// 页面的来源（窗口专用端口那一个）。
  pub origin: Option<String>,
  granted: HashSet<String>,
}

const PAGE_SCRIPT: &str = include_str!("page.js");

pub fn create(app: &AppHandle, shell: &Arc<Shell>) -> tauri::Result<()> {
  let mut builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
    .title("Navi")
    .inner_size(WORK.0, WORK.1)
    .min_inner_size(720.0, 480.0)
    .visible(false)
    .decorations(false)
    .center()
    .prevent_overflow()
    .background_color(tauri::window::Color(0xEF, 0xEF, 0xF0, 0xFF))
    .initialization_script(PAGE_SCRIPT)
    .on_navigation({
      let shell = shell.clone();
      move |url| allow_navigation(&shell, url)
    })
    .on_new_window({
      let app = app.clone();
      move |url, _features| {
        // window.open 与 target=_blank：同源的就地打开，不另起窗口；预览、外链都走系统浏览器。
        let same = app.state::<Arc<Shell>>().page.lock().unwrap().origin.as_deref() == Some(url.origin().ascii_serialization().as_str());
        if same {
          if let Some(window) = app.get_webview_window("main") { let _ = window.navigate(url); }
        } else {
          open_external(url.as_str());
        }
        NewWindowResponse::Deny
      }
    })
    .on_page_load({
      let shell = shell.clone();
      move |_window, payload| {
        if payload.event() == PageLoadEvent::Started {
          shell.send(json!({ "type": "started", "url": payload.url().as_str() }));
        }
      }
    })
    .on_document_title_changed(|window, title| {
      let _ = window.set_title(if title.trim().is_empty() || title == "index.html" { "Navi" } else { &title });
    });
  if let Some(data) = paths::webview_data() {
    builder = builder.data_directory(data);
  }
  let window = builder.build()?;
  append_user_agent(&window);
  let handle = window.clone();
  let maximized = AtomicBool::new(false);
  window.on_window_event(move |event| match event {
    // 关窗不退出：navi 是常驻的工作台，像邮件、Slack 那样点托盘图标就回来；托盘里「退出 Navi」才是真退出。
    tauri::WindowEvent::CloseRequested { api, .. } => {
      api.prevent_close();
      let _ = handle.hide();
    }
    // Win+↑、拖到屏幕顶也会最大化，不只是那颗按钮：按窗口此刻的样子推给页面。
    tauri::WindowEvent::Resized(_) => {
      let now = handle.is_maximized().unwrap_or(false);
      if maximized.swap(now, Ordering::Relaxed) != now {
        push_maximized(&handle);
      }
    }
    _ => {}
  });
  Ok(())
}

/// UA 后面补一段 `NaviWin/<版本>`（同 mac 的 `NaviMac/`）：页面据此知道数据那一站已经在壳的那一屏走过了。
fn append_user_agent(window: &WebviewWindow) {
  #[cfg(windows)]
  {
    let version = window.app_handle().package_info().version.to_string();
    let _ = window.with_webview(move |webview| unsafe {
      use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings2;
      use windows::core::{Interface, HSTRING, PWSTR};
      let Ok(core) = webview.controller().CoreWebView2() else { return };
      let Ok(settings) = core.Settings().and_then(|settings| settings.cast::<ICoreWebView2Settings2>()) else { return };
      let mut current = PWSTR::null();
      if settings.UserAgent(&mut current).is_err() { return; }
      let agent = current.to_string().unwrap_or_default();
      let _ = settings.SetUserAgent(&HSTRING::from(format!("{agent} NaviWin/{version}")));
    });
  }
}

/// 主框架要换文档：壳自己的那一屏和 about:blank 放行；窗口的来源要先认人；别的一律交给系统浏览器。
fn allow_navigation(shell: &Arc<Shell>, url: &Url) -> bool {
  if url.host_str() == Some(LOCAL_HOST) || matches!(url.scheme(), "about" | "data" | "blob") {
    return true;
  }
  let (origin, bound) = {
    let page = shell.page.lock().unwrap();
    (page.origin.clone(), page.bound.clone())
  };
  if origin.as_deref() != Some(url.origin().ascii_serialization().as_str()) {
    open_external(url.as_str());
    return false;
  }
  let Some(bound) = bound else { return true };
  let port = url.port_or_known_default().unwrap_or(80);
  let reason = match health::instance_on(port) {
    health::Answer::Instance(Some(id)) if id == bound => return true,
    health::Answer::Unreachable => "unreachable",
    health::Answer::Instance(_) => "changed",
  };
  shell.send(json!({ "type": "navigationBlocked", "url": url.as_str(), "reason": reason }));
  false
}

fn main_window(app: &AppHandle) -> Option<WebviewWindow> {
  app.get_webview_window("main")
}

/// 盖上本地那一屏：页面在着就先撤掉页面（载回 ui/index.html，它载进来时自己取这一屏）。
pub fn show_screen(app: &AppHandle, shell: &Arc<Shell>, screen: Value) {
  *shell.screen.lock().unwrap() = screen.clone();
  let Some(window) = main_window(app) else { return };
  let local = window.url().ok().is_some_and(|url| url.host_str() == Some(LOCAL_HOST));
  if local {
    let _ = window.emit_to("main", "screen", screen);
  } else if let Ok(url) = Url::parse(&format!("http://{LOCAL_HOST}/index.html")) {
    let _ = window.navigate(url);
  }
}

/// 先把实例号写成 cookie（只绑在窗口专用端口那个来源上），再载页面。在控制器那根管子的读线程上跑：
/// WebView2 的 cookie 接口在主线程的同步回调里调会死锁。
pub fn load(app: &AppHandle, shell: &Arc<Shell>, url: &str, instance: Option<&str>, cookie: Option<&Value>) {
  let Ok(target) = Url::parse(url) else { return };
  let Some(window) = main_window(app) else { return };
  let origin = target.origin().ascii_serialization();
  ensure_page_capability(app, shell, &origin);
  {
    let mut page = shell.page.lock().unwrap();
    page.origin = Some(origin);
    page.bound = instance.map(str::to_string);
  }
  if let (Some(name), Some(value), Some(host)) = (
    cookie.and_then(|cookie| cookie.get("name")).and_then(Value::as_str),
    cookie.and_then(|cookie| cookie.get("value")).and_then(Value::as_str),
    target.host_str(),
  ) {
    let cookie = tauri::webview::Cookie::build((name.to_string(), value.to_string())).domain(host.to_string()).path("/").build();
    let _ = window.set_cookie(cookie);
  }
  let _ = window.navigate(target);
}

/// 页面那一份能调 `page_report`、`page_notify`，而且只能调这两条：按来源（窗口专用端口）现加一条权限。
fn ensure_page_capability(app: &AppHandle, shell: &Arc<Shell>, origin: &str) {
  let mut page = shell.page.lock().unwrap();
  if !page.granted.insert(origin.to_string()) {
    return;
  }
  let capability = tauri::ipc::CapabilityBuilder::new(format!("page-{}", page.granted.len()))
    .remote(format!("{origin}/*"))
    .window("main")
    .permission("allow-page-report")
    .permission("allow-page-notify");
  let _ = app.add_capability(capability);
}

/// 页面在着时原地换路由（同 web 里 git-workbench/navigation.ts 那样推一条历史、发一次 popstate），不重载。
pub fn route(app: &AppHandle, route: &str) {
  let Ok(literal) = serde_json::to_string(route) else { return };
  eval(app, &format!("history.pushState(null, '', {literal}); dispatchEvent(new PopStateEvent('popstate'))"));
}

/// 设置页「桌面应用」那一节的状态（控制器的 pushAppState）。载着的是本地那一屏时页面没有这个入口，空调用。
pub fn app_state(app: &AppHandle, state: &Value) {
  eval(app, &format!("window.__naviAppState && window.__naviAppState({state})"));
}

pub fn eval(app: &AppHandle, script: &str) {
  if let Some(window) = main_window(app) {
    let _ = window.eval(script);
  }
}

/// 首次配置那扇小窗（壳的首启那一屏和随后 web 的三步向导都正好铺满它），进了工作台才展开成工作窗。
pub fn size(app: &AppHandle, size: &str) {
  let Some(window) = main_window(app) else { return };
  let (width, height) = if size == "setup" { SETUP } else { WORK };
  let _ = window.unmaximize();
  fit(&window, LogicalSize::new(width, height));
  reveal(app);
}

/// 开成这么大、摆在屏幕可用区（去掉任务栏）正中；放不下就收到可用区那么大。不收的话窗口比屏幕高，居中时顶边
/// 被推到屏幕外，窗口按钮跟着看不见（1440×900 的窗在 2880×1800、200% 缩放的屏上正是这样）。
fn fit(window: &WebviewWindow, size: LogicalSize<f64>) {
  let monitor = window.current_monitor().ok().flatten().or_else(|| window.primary_monitor().ok().flatten());
  let (Some(monitor), Ok(outer), Ok(inner)) = (monitor, window.outer_size(), window.inner_size()) else {
    let _ = window.set_size(size);
    let _ = window.center();
    return;
  };
  let area = monitor.work_area();
  let size: PhysicalSize<u32> = size.to_physical(monitor.scale_factor());
  // 量出来的是内容区，外面还有一圈看不见的拉伸边。
  let (frame_width, frame_height) = (outer.width.saturating_sub(inner.width), outer.height.saturating_sub(inner.height));
  let width = size.width.min(area.size.width.saturating_sub(frame_width));
  let height = size.height.min(area.size.height.saturating_sub(frame_height));
  let _ = window.set_size(PhysicalSize::new(width, height));
  let _ = window.set_position(PhysicalPosition::new(
    area.position.x + (area.size.width as i32 - (width + frame_width) as i32) / 2,
    area.position.y + (area.size.height as i32 - (height + frame_height) as i32) / 2,
  ));
}

/// 窗口按钮、拖窗口、标题栏归谁画：壳自己办的那几样，返回 true 就不再转给控制器。
fn chrome(app: &AppHandle, kind: &str) -> bool {
  let Some(window) = main_window(app) else { return false };
  match kind {
    "overlay" | "titlebar" => {
      let native = kind == "titlebar";
      if window.is_decorated().unwrap_or(native) != native {
        let _ = window.set_decorations(native);
      }
      push_maximized(&window);
      // titlebar 控制器也要：它把这当成「页面画出来了、按工作窗开」。
      return !native;
    }
    "window:close" => { let _ = window.close(); }
    "window:minimize" => { let _ = window.minimize(); }
    "window:zoom" => {
      let _ = if window.is_maximized().unwrap_or(false) { window.unmaximize() } else { window.maximize() };
    }
    "window:drag" => {
      // 消息到的时候手可能已经松了；这时再开始拖，窗口会粘在指针上直到下一次点击。
      if primary_button_down() { let _ = window.start_dragging(); }
    }
    _ => return false,
  }
  true
}

fn push_maximized(window: &WebviewWindow) {
  let maximized = window.is_maximized().unwrap_or(false);
  let _ = window.eval(format!("window.__naviWindowMaximized && window.__naviWindowMaximized({maximized})"));
}

fn primary_button_down() -> bool {
  #[cfg(windows)]
  unsafe {
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON, VK_RBUTTON};
    use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_SWAPBUTTON};
    // GetAsyncKeyState 问的是物理键：左右键对调过的，主键是右边那颗。
    let key = if GetSystemMetrics(SM_SWAPBUTTON) != 0 { VK_RBUTTON } else { VK_LBUTTON };
    GetAsyncKeyState(key.0 as i32) < 0
  }
  #[cfg(not(windows))]
  true
}

/// 第一次画出东西时才把窗口亮出来（建窗时是藏着的：免得先闪一扇大窗再缩成首启的小窗）。
pub fn reveal(app: &AppHandle) {
  if let Some(window) = main_window(app) {
    if !window.is_visible().unwrap_or(true) {
      let _ = window.show();
      let _ = window.set_focus();
    }
  }
}

pub fn front(app: &AppHandle) {
  if let Some(window) = main_window(app) {
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
  }
}

/// 交给系统默认程序打开。只认网页和邮件链接：页面能发起导航，不能借这里拉起任意程序。
pub fn open_external(url: &str) {
  let Ok(parsed) = Url::parse(url) else { return };
  if matches!(parsed.scheme(), "http" | "https" | "mailto") {
    shell_open(parsed.as_str());
  }
}

pub fn open_path(path: &str) {
  if std::path::Path::new(path).is_dir() {
    shell_open(path);
  }
}

fn shell_open(target: &str) {
  #[cfg(windows)]
  unsafe {
    use windows::core::{w, HSTRING};
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    ShellExecuteW(None, w!("open"), &HSTRING::from(target), None, None, SW_SHOWNORMAL);
  }
  #[cfg(not(windows))]
  let _ = target;
}

/// 原生对话框（最多三个按钮），返回按下的是第几个按钮（关掉 = 最后一个，按「取消」算：最后一个要放最稳妥的那个）。
pub fn dialog(app: &AppHandle, message: &Value) -> i64 {
  let text = |key: &str| message.get(key).and_then(Value::as_str).unwrap_or_default().to_string();
  let buttons: Vec<String> = message.get("buttons").and_then(Value::as_array).map(|list| {
    list.iter().filter_map(Value::as_str).map(str::to_string).collect()
  }).unwrap_or_default();
  let mut builder = app.dialog().message(text("detail")).title(text("title")).kind(MessageDialogKind::Info);
  if let Some(window) = main_window(app).filter(|window| window.is_visible().unwrap_or(false)) {
    builder = builder.parent(&window);
  }
  match buttons.as_slice() {
    [first, second, third, ..] => {
      let result = builder
        .buttons(MessageDialogButtons::YesNoCancelCustom(first.clone(), second.clone(), third.clone()))
        .blocking_show_with_result();
      match result {
        MessageDialogResult::Custom(label) if &label == first => 0,
        MessageDialogResult::Custom(label) if &label == second => 1,
        _ => 2,
      }
    }
    [first, second] => {
      let result = builder.buttons(MessageDialogButtons::OkCancelCustom(first.clone(), second.clone())).blocking_show_with_result();
      match result {
        MessageDialogResult::Ok | MessageDialogResult::Yes => 0,
        MessageDialogResult::Custom(label) if &label == first => 0,
        _ => 1,
      }
    }
    [only] => {
      builder.buttons(MessageDialogButtons::OkCustom(only.clone())).blocking_show_with_result();
      0
    }
    [] => {
      builder.blocking_show_with_result();
      0
    }
  }
}

/// 把还开着的原生对话框提到前面来：弹它时主窗口藏着就没有父窗口，会被别的窗口压住。
pub fn front_dialog(app: &AppHandle) {
  // 主窗口最小化时，它名下的对话框跟着一起不见。
  if let Some(window) = main_window(app).filter(|window| window.is_minimized().unwrap_or(false)) {
    let _ = window.unminimize();
  }
  #[cfg(windows)]
  unsafe {
    use windows::core::BOOL;
    use windows::Win32::Foundation::{HWND, LPARAM};
    use windows::Win32::UI::WindowsAndMessaging::{EnumWindows, GetClassNameW, GetWindowThreadProcessId, IsWindowVisible, SetForegroundWindow};
    // 系统对话框的窗口类名是固定的 #32770；从上往下数，第一个就是最上面那个。
    unsafe extern "system" fn raise(hwnd: HWND, _: LPARAM) -> BOOL {
      let mut owner = 0;
      let mut class = [0u16; 16];
      GetWindowThreadProcessId(hwnd, Some(&mut owner));
      let length = GetClassNameW(hwnd, &mut class) as usize;
      if owner != std::process::id() || !IsWindowVisible(hwnd).as_bool() || String::from_utf16_lossy(&class[..length]) != "#32770" {
        return true.into();
      }
      let _ = SetForegroundWindow(hwnd);
      false.into()
    }
    let _ = EnumWindows(Some(raise), LPARAM(0));
  }
}

// ── 页面与本地那一屏调的几条命令 ────────────────────────────────────────────

#[tauri::command]
pub fn shell_screen(app: AppHandle) -> Value {
  controller::state(&app).screen.lock().unwrap().clone()
}

#[tauri::command]
pub fn shell_action(app: AppHandle, id: String) {
  controller::state(&app).action(&app, &id);
}

#[tauri::command]
pub fn page_report(app: AppHandle, kind: String) {
  if !chrome(&app, &kind) && kind.len() <= 8192 {
    controller::state(&app).send(json!({ "type": "report", "kind": kind }));
  }
}

#[tauri::command]
pub fn page_notify(app: AppHandle, notice: Value) {
  if let Some(notice) = crate::notify::Notice::parse(&notice) {
    crate::notify::show(&app, notice);
  }
}
