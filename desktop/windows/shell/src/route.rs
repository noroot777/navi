// 查更新、下更新从哪条路上网。
//
// 插件（reqwest）自己的取法是环境变量优先、系统设置只补空，而且只认这一条：HTTPS_PROXY 常常是给命令行工具单独配的，
// 指着的那个代理坏了，浏览器照常上网，更新却每次都断，重试多少次也还在同一条路上。桌面程序跟着系统设置走（和浏览器
// 一样），环境变量那条留作备用；断了就换下一条（next），哪条查得到清单，下载就从哪条开始。两处都没配才是直连：
// 配了代理的机器不绕开它直连。
use std::sync::atomic::{AtomicUsize, Ordering};

use reqwest::{ClientBuilder, NoProxy, Proxy};

enum Route {
  /// 系统设置里的手动代理，和它的「不走代理」名单（已写成 NO_PROXY 的格式）。
  System { url: String, bypass: String },
  /// 插件自己的取法：环境变量，没有就是系统设置，再没有就直连。
  Default,
}

pub struct Routes {
  list: Vec<Route>,
  current: AtomicUsize,
}

impl Routes {
  pub fn detect() -> Self {
    let env = env_proxy();
    let list = match system_proxy() {
      Some((url, bypass)) => {
        let same = env.as_deref().is_none_or(|env| env.trim_end_matches('/') == url);
        let mut list = vec![Route::System { url, bypass }];
        if !same { list.push(Route::Default); }
        list
      }
      None => vec![Route::Default],
    };
    Self { list, current: AtomicUsize::new(0) }
  }

  pub fn len(&self) -> usize {
    self.list.len()
  }

  fn current(&self) -> &Route {
    &self.list[self.current.load(Ordering::Relaxed) % self.list.len()]
  }

  pub fn next(&self) {
    self.current.fetch_add(1, Ordering::Relaxed);
  }

  /// 写进日志的名字。不带地址：环境变量里的可能带着账号密码。
  pub fn name(&self) -> &'static str {
    match self.current() {
      Route::System { .. } => "系统代理",
      Route::Default if env_proxy().is_some() => "环境变量里的代理",
      Route::Default => "直连",
    }
  }

  pub fn apply(&self, client: ClientBuilder) -> ClientBuilder {
    match self.current() {
      Route::System { url, bypass } => match Proxy::all(url.as_str()) {
        Ok(proxy) => client.proxy(proxy.no_proxy(NoProxy::from_string(bypass))),
        Err(_) => client,
      },
      Route::Default => client,
    }
  }
}

/// https 请求会用到的那个环境变量（取的次序同 reqwest）。
fn env_proxy() -> Option<String> {
  ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"].iter().find_map(|key| std::env::var(key).ok().filter(|value| !value.trim().is_empty()))
}

#[cfg(windows)]
fn system_proxy() -> Option<(String, String)> {
  let settings = windows_registry::CURRENT_USER.open("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings").ok()?;
  if settings.get_u32("ProxyEnable").unwrap_or(0) == 0 {
    return None;
  }
  let url = https_server(&settings.get_string("ProxyServer").ok()?)?;
  Some((url, no_proxy_list(&settings.get_string("ProxyOverride").unwrap_or_default())))
}

#[cfg(not(windows))]
fn system_proxy() -> Option<(String, String)> {
  None
}

/// ProxyServer 是一个地址，或者按协议分开写（`http=a:1;https=b:2;socks=c:3`）。只有 socks 的不认。
#[cfg_attr(not(windows), allow(dead_code))]
fn https_server(raw: &str) -> Option<String> {
  let entries = || raw.split(';').map(str::trim).filter(|entry| !entry.is_empty());
  let named = |name: &str| entries().filter_map(|entry| entry.split_once('=')).find(|(key, _)| key.trim().eq_ignore_ascii_case(name)).map(|(_, value)| value.trim());
  let server = named("https").or_else(|| named("http")).or_else(|| entries().find(|entry| !entry.contains('=')))?;
  let server = server.trim_end_matches('/');
  Some(if server.contains("://") { server.to_string() } else { format!("http://{server}") })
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
  use super::{https_server, no_proxy_list};

  #[test]
  fn reads_windows_proxy_settings() {
    assert_eq!(https_server("127.0.0.1:7897").as_deref(), Some("http://127.0.0.1:7897"));
    assert_eq!(https_server("http=a:1;https=b:2;socks=c:3").as_deref(), Some("http://b:2"));
    assert_eq!(https_server("http=a:1").as_deref(), Some("http://a:1"));
    assert_eq!(https_server("socks=c:3"), None);
    assert_eq!(https_server(""), None);
    assert_eq!(no_proxy_list("localhost;127.*;172.16.*;*.corp;10.0.0.1;<local>"), "localhost,127.0.0.0/8,172.16.0.0/16,corp,10.0.0.1");
  }
}
