use std::{
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
    sync::Mutex,
};

use serde::{Deserialize, Serialize};

use crate::{
    global_config_dir, load_or_create_sidecar_credentials, require_ready, sidecar_credentials_path,
    write_ports_json_at, SidecarCredentials,
};

const SCHEMA_VERSION: u32 = 1;
const REENTER_CREDENTIALS: &str = "OPENCODE_PROFILE_REENTER_CREDENTIALS: Enter the credentials for the custom OpenCode service in Settings.";
static PROFILE_WRITE_LOCK: Mutex<()> = Mutex::new(());

// Keep managed routing and its credentials in the host's existing port and auth
// registries. This document stores only the user's selection and, for a custom
// service, that service's credentials.
#[derive(Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub(crate) enum OpenCodeProfile {
    Managed {},
    Custom {
        base_url: String,
        username: String,
        password: String,
    },
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProfileDocument {
    schema_version: u32,
    profile: OpenCodeProfile,
}

#[derive(Clone, Copy)]
enum WriteMode {
    Save,
    Import,
}

fn profile_path() -> PathBuf {
    global_config_dir().join("opencode-profile.json")
}

fn canonical_profile(profile: OpenCodeProfile) -> Result<OpenCodeProfile, String> {
    let OpenCodeProfile::Custom { base_url, username, password } = profile else {
        return Ok(profile);
    };
    let address = base_url.trim();
    let invalid_url = || "Use an absolute HTTP(S) OpenCode URL without embedded credentials, query or fragment.".to_owned();
    let (scheme, remainder) = address.split_once("://").ok_or_else(invalid_url)?;
    let authority = remainder.split(['/', '?', '#']).next().unwrap_or_default();
    if !(scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https"))
        || authority.is_empty()
        || authority.contains('@')
    {
        return Err(invalid_url());
    }
    let url = tauri::Url::parse(address).map_err(|_| invalid_url())?;
    if url.host_str().is_none() || !url.username().is_empty() || url.password().is_some()
        || url.query().is_some() || url.fragment().is_some()
    {
        return Err(invalid_url());
    }
    // OpenCode's HTTP and SSE clients encode Basic credentials with btoa.
    if username.contains(':') || username.chars().chain(password.chars())
        .any(|character| character.is_control() || u32::from(character) > 255)
    {
        return Err("OpenCode credentials are invalid for HTTP Basic authentication.".into());
    }
    Ok(OpenCodeProfile::Custom {
        // API client appends a route beginning with '/'. Keep reverse proxy
        // prefixes and escaped path segments while removing trailing slashes.
        base_url: url.as_str().trim_end_matches('/').to_owned(),
        username,
        password,
    })
}

fn read_profile_at(path: &Path) -> Result<Option<OpenCodeProfile>, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() => {}
        Ok(_) => return Err("OpenCode profile must be a regular file.".into()),
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("Could not read the OpenCode profile.".into()),
    }
    let bytes = fs::read(path).map_err(|_| "Could not read the OpenCode profile.")?;
    let document: ProfileDocument = serde_json::from_slice(&bytes)
        .map_err(|_| "The OpenCode profile is invalid.")?;
    if document.schema_version != SCHEMA_VERSION {
        return Err("The OpenCode profile version is unsupported.".into());
    }
    canonical_profile(document.profile).map(Some)
}

fn validate_credential(
    profile: &OpenCodeProfile,
    mode: WriteMode,
    is_local_password: impl FnOnce(&str) -> Result<bool, String>,
) -> Result<(), String> {
    if let OpenCodeProfile::Custom { password, .. } = profile {
        // An older WebView could auto-fill the local password on a custom
        // profile. A manual save can explicitly use the old literal fixture
        // password if it is not a real managed credential on this installation.
        if (matches!(mode, WriteMode::Import) && password == "test123")
            || (!password.is_empty() && is_local_password(password)?)
        {
            return Err(REENTER_CREDENTIALS.into());
        }
    }
    Ok(())
}

fn is_local_password(password: &str) -> Result<bool, String> {
    let cannot_check = "Could not verify OpenCode credentials against the local service credentials.";
    let active = load_or_create_sidecar_credentials().map_err(|_| cannot_check)?;
    if active.password == password {
        return Ok(true);
    }
    // The old renderer may have kept the persisted password when a host process
    // was later started with a different environment override.
    match fs::read(sidecar_credentials_path()) {
        Ok(bytes) => {
            let saved: SidecarCredentials = serde_json::from_slice(&bytes).map_err(|_| cannot_check)?;
            Ok(saved.password == password)
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(_) => Err(cannot_check.into()),
    }
}

fn write_profile_at(
    path: &Path,
    proposed: OpenCodeProfile,
    mode: WriteMode,
    is_local_password: impl FnOnce(&str) -> Result<bool, String>,
) -> Result<OpenCodeProfile, String> {
    // Serializes import-if-absent with settings saves. The brand lease guards
    // competing product instances, and readers only see atomically replaced files.
    let _lock = PROFILE_WRITE_LOCK
        .lock()
        .map_err(|_| "The OpenCode profile could not be locked.")?;
    if matches!(mode, WriteMode::Import) {
        if let Some(existing) = read_profile_at(path)? {
            validate_credential(&existing, WriteMode::Save, is_local_password)?;
            return Ok(existing);
        }
    }
    let profile = canonical_profile(proposed)?;
    validate_credential(&profile, mode, is_local_password)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|_| "Could not create the OpenCode profile directory.")?;
    }
    let document = ProfileDocument { schema_version: SCHEMA_VERSION, profile };
    let json = serde_json::to_string_pretty(&document)
        .map_err(|_| "Could not serialize the OpenCode profile.")?;
    write_ports_json_at(path, &json).map_err(|_| "Could not save the OpenCode profile.")?;
    Ok(document.profile)
}

fn require_main_window(label: &str) -> Result<(), String> {
    if label == "main" {
        Ok(())
    } else {
        Err("The OpenCode profile is only available in the main window.".into())
    }
}

#[tauri::command]
pub(crate) async fn get_opencode_profile(
    window: tauri::WebviewWindow,
) -> Result<Option<OpenCodeProfile>, String> {
    require_main_window(window.label())?;
    require_ready()?;
    tauri::async_runtime::spawn_blocking(|| {
        let profile = read_profile_at(&profile_path())?;
        if let Some(ref profile) = profile {
            validate_credential(profile, WriteMode::Save, is_local_password)?;
        }
        Ok(profile)
    })
    .await
    .map_err(|_| "Could not load the OpenCode profile.")?
}

async fn write_from_main(
    window: tauri::WebviewWindow,
    profile: OpenCodeProfile,
    mode: WriteMode,
) -> Result<OpenCodeProfile, String> {
    require_main_window(window.label())?;
    require_ready()?;
    tauri::async_runtime::spawn_blocking(move || {
        write_profile_at(&profile_path(), profile, mode, is_local_password)
    })
    .await
    .map_err(|_| "Could not save the OpenCode profile.")?
}

#[tauri::command]
pub(crate) async fn save_opencode_profile(
    window: tauri::WebviewWindow,
    profile: OpenCodeProfile,
) -> Result<OpenCodeProfile, String> {
    write_from_main(window, profile, WriteMode::Save).await
}

#[tauri::command]
pub(crate) async fn import_opencode_profile(
    window: tauri::WebviewWindow,
    profile: OpenCodeProfile,
) -> Result<OpenCodeProfile, String> {
    write_from_main(window, profile, WriteMode::Import).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct Fixture(std::path::PathBuf);

    impl Fixture {
        fn new(tag: &str) -> Self {
            let timestamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
            Self(std::env::temp_dir().join(format!(
                "uw-opencode-profile-{}-{}-{}",
                tag,
                std::process::id(),
                timestamp
            )))
        }

        fn profile_path(&self) -> std::path::PathBuf {
            self.0.join("opencode-profile.json")
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn custom(base_url: &str, password: &str) -> OpenCodeProfile {
        OpenCodeProfile::Custom {
            base_url: base_url.into(),
            username: "operator".into(),
            password: password.into(),
        }
    }

    fn managed_password(password: &str) -> Result<bool, String> {
        Ok(matches!(password, "active-local-secret" | "previous-local-secret"))
    }

    #[test]
    fn ac_sched_009_profile_is_versioned_brand_local_and_canonical() {
        let fixture = Fixture::new("scoped");
        let path_a = fixture.0.join("ultrawork").join("opencode-profile.json");
        let path_b = fixture.0.join("mywork").join("opencode-profile.json");
        assert!(read_profile_at(&path_a).unwrap().is_none());
        assert!(read_profile_at(&path_b).unwrap().is_none());
        write_profile_at(
            &path_a,
            custom("  https://EXAMPLE.org/api/// ", "custom-fixture"),
            WriteMode::Save,
            managed_password,
        )
        .unwrap();
        write_profile_at(
            &path_b,
            OpenCodeProfile::Managed {},
            WriteMode::Save,
            managed_password,
        )
        .unwrap();
        let disk_a: serde_json::Value = serde_json::from_slice(&std::fs::read(&path_a).unwrap()).unwrap();
        assert_eq!(disk_a["schemaVersion"], 1);
        assert_eq!(disk_a["profile"]["baseUrl"], "https://example.org/api");
        let disk_b: serde_json::Value = serde_json::from_slice(&std::fs::read(&path_b).unwrap()).unwrap();
        assert_eq!(disk_b["profile"], serde_json::json!({ "kind": "managed" }));
        assert!(matches!(
            read_profile_at(&path_a).unwrap(),
            Some(OpenCodeProfile::Custom { base_url, .. }) if base_url == "https://example.org/api"
        ));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(path_a).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }

    #[test]
    fn ac_sched_024_legacy_import_cannot_replace_an_existing_profile() {
        let fixture = Fixture::new("import-once");
        let path = fixture.profile_path();
        write_profile_at(
            &path,
            OpenCodeProfile::Managed {},
            WriteMode::Import,
            managed_password,
        )
        .unwrap();
        assert!(matches!(
            write_profile_at(
                &path,
                custom("https://example.org", "another-password"),
                WriteMode::Import,
                managed_password
            )
            .unwrap(),
            OpenCodeProfile::Managed {}
        ));
        assert!(matches!(read_profile_at(&path).unwrap(), Some(OpenCodeProfile::Managed {})));
    }

    #[test]
    fn ac_sched_024_rejects_inherited_credentials_without_saving() {
        let fixture = Fixture::new("reject-credentials");
        let path = fixture.profile_path();
        for password in ["test123", "active-local-secret", "previous-local-secret"] {
            let error = write_profile_at(
                &path,
                custom("https://example.org", password),
                WriteMode::Import,
                managed_password,
            )
            .err()
            .unwrap();
            assert!(error.starts_with("OPENCODE_PROFILE_REENTER_CREDENTIALS:"));
            assert!(!error.contains(password));
            assert!(!path.exists());
        }
        assert!(write_profile_at(
            &path,
            custom("https://example.org", "active-local-secret"),
            WriteMode::Save,
            managed_password
        )
        .is_err());
        write_profile_at(
            &path,
            custom("https://example.org", "test123"),
            WriteMode::Save,
            managed_password,
        )
        .unwrap();
    }

    #[test]
    fn invalid_profiles_are_explicit_errors_and_import_preserves_them() {
        let fixture = Fixture::new("invalid");
        let path = fixture.profile_path();
        for invalid_url in [
            "ftp://example.org",
            "/relative/path",
            "https://embedded-secret@example.org",
            "https://example.org/?token=embedded-secret",
            "https://example.org/#embedded-secret",
        ] {
            let error = write_profile_at(&path, custom(invalid_url, ""), WriteMode::Save, managed_password)
                .err()
                .unwrap();
            assert!(!error.contains("embedded-secret"));
            assert!(!path.exists());
        }
        std::fs::create_dir_all(&fixture.0).unwrap();
        let unsupported = br#"{"schemaVersion":2,"profile":{"kind":"managed"}}"#;
        std::fs::write(&path, unsupported).unwrap();
        assert!(read_profile_at(&path).is_err());
        assert!(write_profile_at(&path, OpenCodeProfile::Managed {}, WriteMode::Import, managed_password).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), unsupported);
    }

    #[test]
    fn only_main_window_label_is_authorized() {
        assert!(require_main_window("main").is_ok());
        assert!(require_main_window("child").is_err());
    }
}
