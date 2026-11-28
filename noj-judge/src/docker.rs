//! Docker daemon 连接与 endpoint 校验。

use anyhow::{bail, Context, Result};
use bollard::query_parameters::ListImagesOptionsBuilder;
use bollard::{Docker, API_DEFAULT_VERSION};
use std::collections::BTreeMap;

use crate::dual::config::OFFICIAL_JUDGE_IMAGE_NAMES;

/// 默认使用的宿主 Docker Unix socket。
pub const DEFAULT_DOCKER_HOST: &str = "unix:///var/run/docker.sock";

/// 校验并连接配置的 Unix Docker endpoint。
///
/// 不支持未经认证的 TCP/HTTP Docker API，避免把完整 Docker 控制面暴露到网络。
pub fn connect(docker_host: &str) -> Result<Docker> {
    let socket_path = validate_endpoint(docker_host)?;
    Docker::connect_with_unix(socket_path, 120, API_DEFAULT_VERSION)
        .context("连接配置的 Docker Unix socket 失败")
}

/// 校验 Docker endpoint，返回去掉 `unix://` 前缀的 socket 路径。
pub fn validate_endpoint(docker_host: &str) -> Result<&str> {
    let socket_path = docker_host
        .strip_prefix("unix://")
        .ok_or_else(|| anyhow::anyhow!("JUDGE_DOCKER_HOST 仅支持 unix:// endpoint"))?;

    if socket_path.is_empty() {
        bail!("JUDGE_DOCKER_HOST 不得为空");
    }

    Ok(socket_path)
}

/// 扫描本地 Docker daemon 上已拉取的 NOJ 官方标准评测镜像及其 RepoTags（只读，绝不自动拉取）。
///
/// 返回 `逻辑镜像名 -> 已安装标签列表`，随心跳上报给 Core 做版本合规校验。
pub async fn list_official_images(docker: &Docker) -> BTreeMap<String, Vec<String>> {
    let mut result: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let options = ListImagesOptionsBuilder::new().all(false).build();
    let Ok(images) = docker.list_images(Some(options)).await else {
        return result;
    };
    for image in images {
        for tag in image.repo_tags {
            if tag == "<none>:<none>" {
                continue;
            }
            let without_digest = tag.split('@').next().unwrap_or(&tag);
            let basename = without_digest.rsplit('/').next().unwrap_or(without_digest);
            let name = basename.split(':').next().unwrap_or(basename);
            if OFFICIAL_JUDGE_IMAGE_NAMES.contains(&name) {
                let entry = result.entry(name.to_string()).or_default();
                if !entry.contains(&tag) {
                    entry.push(tag);
                }
            }
        }
    }
    for tags in result.values_mut() {
        tags.sort();
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_endpoint_is_allowed() {
        assert_eq!(
            validate_endpoint(DEFAULT_DOCKER_HOST).unwrap(),
            "/var/run/docker.sock"
        );
    }

    #[test]
    fn custom_unix_socket_path_is_allowed() {
        assert_eq!(
            validate_endpoint("unix:///run/docker.sock").unwrap(),
            "/run/docker.sock"
        );
    }

    #[test]
    fn non_unix_endpoints_are_rejected() {
        for host in ["tcp://docker:2375", "http://docker:2375", ""] {
            assert!(validate_endpoint(host).is_err());
        }
    }
}
