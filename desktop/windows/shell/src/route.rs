// 查更新、下更新从哪条路上网。
//
// 插件（reqwest）自己的取法是环境变量优先、系统设置只补空，而且只认这一条：HTTPS_PROXY 常常是给命令行工具单独配的，
// 指着的那个代理坏了，浏览器照常上网，更新却每次都断，重试多少次也还在同一条路上。桌面程序跟着系统设置走（和浏览器
// 一样），环境变量那条留作备用；断了就换下一条（next），哪条查得到清单，下载就从哪条开始。没有一处配了能用的代理才直连：
// 配了代理的机器不绕开它直连。
//
// 插件自己的取法这里一概不用：每条路在列出来的时候就认好地址、建好代理（plan），日志里的名字、去重和真正连的是同一份。
// 认不出的地址、SOCKS（插件的 reqwest 没开）不列进来。
use std::sync::Mutex;

use reqwest::{ClientBuilder, NoProxy, Proxy, Url};

struct Route {
  /// 写进日志的名字。不带地址：环境变量里的可能带着账号密码。
  name: &'static str,
  /// 代理的地址和建好的代理；没有就是直连。
  proxy: Option<(Url, Proxy)>,
}

impl Route {
  fn new(name: &'static str, url: Url, bypass: Option<NoProxy>) -> Option<Self> {
    let proxy = Proxy::all(url.clone()).ok()?.no_proxy(bypass);
    Some(Self { name, proxy: Some((url, proxy)) })
  }

  fn url(&self) -> Option<&Url> {
    self.proxy.as_ref().map(|(url, _)| url)
  }
}

struct State {
  list: Vec<Route>,
  current: usize,
}

pub struct Routes(Mutex<State>);

impl Routes {
  pub fn detect() -> Self {
    Self(Mutex::new(State { list: detect(), current: 0 }))
  }

  /// 重读一遍设置：查到新版之后用户可能改过代理。正走着的那条还在就接着走它，不在了从头挑。
  pub fn refresh(&self) {
    self.replace(detect());
  }

  fn replace(&self, list: Vec<Route>) {
    let mut state = self.0.lock().unwrap();
    let kept = list.iter().position(|route| route.name == state.list[state.current].name && route.url() == state.list[state.current].url());
    *state = State { list, current: kept.unwrap_or(0) };
  }

  pub fn len(&self) -> usize {
    self.0.lock().unwrap().list.len()
  }

  pub fn next(&self) {
    let mut state = self.0.lock().unwrap();
    state.current = (state.current + 1) % state.list.len();
  }

  pub fn name(&self) -> &'static str {
    let state = self.0.lock().unwrap();
    state.list[state.current].name
  }

  pub fn apply(&self, client: ClientBuilder) -> ClientBuilder {
    let state = self.0.lock().unwrap();
    match &state.list[state.current].proxy {
      Some((_, proxy)) => client.proxy(proxy.clone()),
      None => client.no_proxy(),
    }
  }
}

fn detect() -> Vec<Route> {
  plan(system_proxy(), env_proxy(|key| std::env::var(key).ok()), NoProxy::from_env())
}

/// 依次能走的路，至少一条。system 带着它的「不走代理」名单（已写成 NO_PROXY 的格式）。
fn plan(system: Option<(Url, String)>, env: Option<Url>, env_bypass: Option<NoProxy>) -> Vec<Route> {
  let mut list: Vec<Route> = system.and_then(|(url, bypass)| Route::new("系统代理", url, NoProxy::from_string(&bypass))).into_iter().collect();
  if let Some(url) = env.filter(|url| list.iter().all(|route| route.url() != Some(url))) {
    list.extend(Route::new("环境变量里的代理", url, env_bypass));
  }
  if list.is_empty() { list.push(Route { name: "直连", proxy: None }); }
  list
}

/// 代理地址认成统一的写法（没写协议的是 http）；空的、认不出的、不是 HTTP 代理的不要。
fn proxy_url(raw: &str) -> Option<Url> {
  let raw = raw.trim();
  let url = Url::parse(&if raw.contains("://") { raw.to_string() } else { format!("http://{raw}") }).ok()?;
  (matches!(url.scheme(), "http" | "https") && url.has_host()).then_some(url)
}

/// https 请求会用到的那个环境变量（次序同 reqwest）；留空的、用不了的看下一个。
fn env_proxy(var: impl Fn(&str) -> Option<String>) -> Option<Url> {
  ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"].iter().find_map(|key| proxy_url(&var(key)?))
}

#[cfg(windows)]
fn system_proxy() -> Option<(Url, String)> {
  let settings = windows_registry::CURRENT_USER.open("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings").ok()?;
  if settings.get_u32("ProxyEnable").unwrap_or(0) == 0 {
    return None;
  }
  let url = https_server(&settings.get_string("ProxyServer").ok()?)?;
  Some((url, no_proxy_list(&settings.get_string("ProxyOverride").unwrap_or_default())))
}

#[cfg(not(windows))]
fn system_proxy() -> Option<(Url, String)> {
  None
}

/// ProxyServer 是一个地址，或者按协议分开写（`http=a:1;https=b:2;socks=c:3`）：先 https 那栏，留空或用不了再看 http 那栏。
#[cfg_attr(not(windows), allow(dead_code))]
fn https_server(raw: &str) -> Option<Url> {
  let entries = || raw.split(';').map(|entry| entry.split_once('=').map_or(("", entry), |(key, value)| (key.trim(), value)));
  ["https", "http", ""].iter().find_map(|name| entries().filter(|(key, _)| key.eq_ignore_ascii_case(name)).find_map(|(_, value)| proxy_url(value)))
}

/// ProxyOverride（`localhost;127.*;*.corp;<local>`）写成 NO_PROXY 的格式：`127.*` 是 `127.0.0.0/8`，`*.corp` 是 `corp`。
#[cfg_attr(not(windows), allow(dead_code))]
fn no_proxy_list(raw: &str) -> String {
  raw.split(';').map(str::trim).filter(|entry| !entry.is_empty() && !entry.starts_with('<')).map(|entry| subnet(entry).unwrap_or_else(|| entry.trim_start_matches("*.").to_string())).collect::<Vec<_>>().join(",")
}

fn subnet(entry: &str) -> Option<String> {
  let fixed: Vec<&str> = entry.split('.').take_while(|part| *part != "*").collect();
  let wild = entry.split('.').skip(fixed.len());
  if fixed.is_empty() || fixed.len() > 3 || wild.clone().next().is_none() || wild.clone().any(|part| part != "*") || fixed.iter().any(|part| part.parse::<u8>().is_err()) {
    return None;
  }
  let octets: Vec<&str> = fixed.iter().copied().chain(std::iter::repeat("0")).take(4).collect();
  Some(format!("{}/{}", octets.join("."), fixed.len() * 8))
}

#[cfg(test)]
mod tests {
  use super::*;

  fn url(raw: &str) -> Url {
    proxy_url(raw).unwrap()
  }

  fn system(raw: &str) -> Option<(Url, String)> {
    https_server(raw).map(|url| (url, String::new()))
  }

  fn names(list: &[Route]) -> Vec<&str> {
    list.iter().map(|route| route.name).collect()
  }

  #[test]
  fn reads_windows_proxy_settings() {
    assert_eq!(https_server("127.0.0.1:7897"), Some(url("http://127.0.0.1:7897")));
    assert_eq!(https_server("http=a:1;https=b:2;socks=c:3"), Some(url("http://b:2")));
    for raw in ["http=a:1", "http=a:1;https=", "http=a:1; HTTPS = ", "http=a:1;https=socks5://c:3"] {
      assert_eq!(https_server(raw), Some(url("http://a:1")), "{raw}");
    }
    for raw in ["", "https=", "socks=c:3", "socks5://c:3", "socks4://c:3", "https=http://", "a b:1"] {
      assert_eq!(https_server(raw), None, "{raw}");
    }
    assert_eq!(no_proxy_list("localhost;127.*;172.16.*;*.corp;10.0.0.1;<local>"), "localhost,127.0.0.0/8,172.16.0.0/16,corp,10.0.0.1");
  }

  #[test]
  fn reads_env_past_blank_and_unusable_ones() {
    let env = |vars: &'static [(&str, &str)]| env_proxy(move |key| vars.iter().find(|(name, _)| *name == key).map(|(_, value)| value.to_string()));
    assert_eq!(env(&[("HTTPS_PROXY", " "), ("https_proxy", "b:2")]), Some(url("http://b:2")));
    assert_eq!(env(&[("HTTPS_PROXY", "socks5://c:3"), ("ALL_PROXY", "http://a:1")]), Some(url("http://a:1")));
    assert_eq!(env(&[("HTTPS_PROXY", "")]), None);
  }

  #[test]
  fn lists_each_way_out_once() {
    assert_eq!(names(&plan(system("a:1"), Some(url("b:2")), None)), ["系统代理", "环境变量里的代理"]);
    for same in ["a:1", " http://a:1/ ", "HTTP://A:1"] {
      assert_eq!(names(&plan(system("a:1"), Some(url(same)), None)), ["系统代理"], "{same}");
    }
    assert_eq!(names(&plan(system("socks=c:3"), Some(url("b:2")), None)), ["环境变量里的代理"]);
    assert_eq!(names(&plan(None, None, None)), ["直连"]);
  }

  #[test]
  fn refresh_keeps_the_working_way_and_drops_the_stale_one() {
    let current = |routes: &Routes| { let state = routes.0.lock().unwrap(); state.list[state.current].url().map(Url::to_string) };
    let routes = Routes(Mutex::new(State { list: plan(system("a:1"), Some(url("b:2")), None), current: 0 }));
    routes.replace(plan(system("c:3"), Some(url("b:2")), None));
    assert_eq!(current(&routes).as_deref(), Some("http://c:3/"), "系统代理换了端口就走新的");
    routes.next();
    routes.replace(plan(system("d:4"), Some(url("b:2")), None));
    assert_eq!(current(&routes).as_deref(), Some("http://b:2/"), "正走着的那条还在就接着走它");
    routes.replace(plan(None, None, None));
    assert_eq!((current(&routes), routes.name()), (None, "直连"));
  }
}
