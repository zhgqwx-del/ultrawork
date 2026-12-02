//! Process ownership probes without starting a WMI/PowerShell child.
use super::{compare_windows_identity, ProcessIdentity};
use std::collections::BTreeMap;
use std::ffi::OsString;
use std::os::windows::ffi::OsStringExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::PathBuf;
use windows_sys::Win32::Foundation::{
    GetLastError, ERROR_INSUFFICIENT_BUFFER, ERROR_INVALID_PARAMETER, ERROR_NO_MORE_FILES,
    FILETIME, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows_sys::Win32::System::Threading::{
    GetProcessTimes, OpenProcess, QueryFullProcessImageNameW, TerminateProcess, WaitForSingleObject,
    PROCESS_ACCESS_RIGHTS, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
    PROCESS_TERMINATE,
};

// Ok(None) establishes absence. Access denied and other failures remain unknown.
fn open(pid: u32, access: PROCESS_ACCESS_RIGHTS) -> Result<Option<OwnedHandle>, ()> {
    if pid == 0 { return Err(()); }
    let handle = unsafe { OpenProcess(access, 0, pid) };
    if !handle.is_null() {
        return Ok(Some(unsafe { OwnedHandle::from_raw_handle(handle) }));
    }
    match unsafe { GetLastError() } {
        ERROR_INVALID_PARAMETER => Ok(None),
        _ => Err(()),
    }
}

fn alive(process: &OwnedHandle) -> Result<bool, ()> {
    match unsafe { WaitForSingleObject(process.as_raw_handle(), 0) } {
        WAIT_TIMEOUT => Ok(true),
        WAIT_OBJECT_0 => Ok(false),
        _ => Err(()),
    }
}

pub(super) fn present(pid: u32) -> Option<bool> {
    match open(pid, PROCESS_SYNCHRONIZE).ok()? {
        Some(process) => alive(&process).ok(),
        None => Some(false),
    }
}

fn executable(process: HANDLE) -> Result<PathBuf, ()> {
    fn read(process: HANDLE, buffer: &mut [u16]) -> Result<PathBuf, u32> {
        let mut length = buffer.len() as u32;
        if unsafe { QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, buffer.as_mut_ptr(), &mut length) } == 0 {
            return Err(unsafe { GetLastError() });
        }
        let words = buffer.get(..length as usize).filter(|words| !words.is_empty()).ok_or(ERROR_INVALID_PARAMETER)?;
        Ok(PathBuf::from(OsString::from_wide(words)))
    }

    match read(process, &mut [0; 260]) {
        Ok(path) => Ok(path),
        Err(ERROR_INSUFFICIENT_BUFFER) => read(process, &mut vec![0; 32_768]).map_err(|_| ()),
        Err(_) => Err(()),
    }
}

fn birth(process: HANDLE) -> Result<u64, ()> {
    let [mut creation, mut exit, mut kernel, mut user] = [FILETIME::default(); 4];
    if unsafe { GetProcessTimes(process, &mut creation, &mut exit, &mut kernel, &mut user) } == 0 {
        return Err(());
    }
    let ticks = (u64::from(creation.dwHighDateTime) << 32) | u64::from(creation.dwLowDateTime);
    (ticks > 0).then_some(ticks).ok_or(())
}

pub(super) fn inspect(pid: u32, include_parent: bool) -> Result<Option<ProcessIdentity>, ()> {
    let Some(process) = open(pid, PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE)? else { return Ok(None) };
    inspect_handle(&process, pid, include_parent)
}

fn inspect_handle(process: &OwnedHandle, pid: u32, include_parent: bool) -> Result<Option<ProcessIdentity>, ()> {
    if !alive(process)? { return Ok(None); }
    // A single kernel handle binds the image, creation time and exit checks to
    // the same process, even if a later request reuses the numerical PID.
    let path = executable(process.as_raw_handle());
    let started = birth(process.as_raw_handle());
    let parent_pid = if include_parent { parent_of(pid) } else { None };
    if !alive(process)? { return Ok(None); }
    Ok(Some(ProcessIdentity {
        pid,
        executable: path?,
        started_at: format!("filetime:{}", started?),
        parent_pid,
    }))
}

pub(super) fn terminate_verified(expected: &ProcessIdentity) -> bool {
    let access = PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE | PROCESS_TERMINATE;
    let process = match open(expected.pid, access) {
        Ok(Some(process)) => process,
        Ok(None) => return true,
        Err(()) => return false,
    };
    let actual = match inspect_handle(&process, expected.pid, false) {
        Ok(Some(actual)) => actual,
        Ok(None) => return true,
        Err(()) => return false,
    };
    match compare_windows_identity(expected, &actual) {
        Some(false) => true,
        None => false,
        Some(true) => {
            if unsafe { TerminateProcess(process.as_raw_handle(), 1) } == 0 {
                return alive(&process) == Ok(false);
            }
            unsafe { WaitForSingleObject(process.as_raw_handle(), 400) == WAIT_OBJECT_0 }
        }
    }
}

fn visit_processes(mut visit: impl FnMut(u32, u32) -> bool) -> Option<()> {
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snapshot == INVALID_HANDLE_VALUE || snapshot.is_null() { return None; }
    let snapshot = unsafe { OwnedHandle::from_raw_handle(snapshot) };
    let mut entry = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
    let mut found = unsafe { Process32FirstW(snapshot.as_raw_handle(), &mut entry) };
    while found != 0 {
        if !visit(entry.th32ProcessID, entry.th32ParentProcessID) { return Some(()); }
        found = unsafe { Process32NextW(snapshot.as_raw_handle(), &mut entry) };
    }
    (unsafe { GetLastError() } == ERROR_NO_MORE_FILES).then_some(())
}

fn parent_of(pid: u32) -> Option<u32> {
    let mut parent = None;
    visit_processes(|id, ppid| {
        if id == pid { parent = Some(ppid); }
        id != pid
    })?;
    parent
}

pub(super) fn current_processes() -> Option<BTreeMap<u32, Option<u32>>> {
    let mut rows = BTreeMap::new();
    visit_processes(|pid, parent| {
        rows.insert(pid, Some(parent));
        true
    })?;
    Some(rows)
}
