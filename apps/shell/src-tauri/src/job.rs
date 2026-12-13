//! Windows 操作系统内核级进程树同生共死管理（Job Object `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）。
//! 非 Windows 平台提供最小平滑降级实现，便于跨平台语法与单测编写。

use std::io;
use std::process::{Child, Command, ExitStatus};

#[cfg(windows)]
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
#[cfg(windows)]
use windows_sys::Win32::{
    Foundation::INVALID_HANDLE_VALUE,
    System::{
        Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32},
        JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicAccountingInformation,
            JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
            TerminateJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        },
        Threading::{GetCurrentProcess, OpenThread, ResumeThread, CREATE_NO_WINDOW, CREATE_SUSPENDED, THREAD_SUSPEND_RESUME},
    },
};

/// 将 Win32 BOOL 返回值（`0` 表示失败）转换为标准 `io::Result<()>`。
#[cfg(windows)]
fn win_ok(ok: i32) -> io::Result<()> {
    if ok == 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
}

/// 对外部子进程设置无黑框创建标志（仅 Windows 生效）。
pub fn apply_no_window_flag(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    let _ = command;
}

/// 持有 Windows Job Object 句柄：配置 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`，
/// 句柄关闭或主壳子崩溃时由 OS 内核自动一次性终止整个后代进程树。
#[cfg(windows)]
pub struct ProcessJob {
    handle: OwnedHandle,
}

#[cfg(windows)]
impl ProcessJob {
    /// 创建具备 `KILL_ON_JOB_CLOSE` 语义的匿名 Job Object。
    pub fn create_kill_on_close() -> Result<Self, String> {
        let raw = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if raw.is_null() {
            return Err(format!("创建 Windows Job Object 失败：{}", io::Error::last_os_error()));
        }
        let job = Self { handle: unsafe { OwnedHandle::from_raw_handle(raw) } };
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok = unsafe {
            SetInformationJobObject(
                job.handle.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                &limits as *const _ as *const _,
                std::mem::size_of_val(&limits) as u32,
            )
        };
        win_ok(ok).map_err(|e| format!("设置 JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE 失败：{e}"))?;
        Ok(job)
    }

    /// 将当前主壳子进程加入外层 Job Object（兜底保护）。
    pub fn attach_current_process() -> Result<Self, String> {
        let job = Self::create_kill_on_close()?;
        job.assign(unsafe { GetCurrentProcess() })
            .map_err(|e| format!("将壳子进程绑定外层 Job Object 失败：{e}"))?;
        Ok(job)
    }

    /// 将指定进程句柄纳入该 Job Object。
    pub fn assign(&self, process_handle: RawHandle) -> io::Result<()> {
        win_ok(unsafe { AssignProcessToJobObject(self.handle.as_raw_handle(), process_handle) })
    }

    /// 一次性终止 Job 内所有存活进程及其全部后代。
    pub fn terminate(&self) -> io::Result<()> {
        win_ok(unsafe { TerminateJobObject(self.handle.as_raw_handle(), 1) })
    }

    /// 查询当前 Job 内是否已无任何存活进程。
    pub fn is_empty(&self) -> io::Result<bool> {
        Ok(self.active_processes()? == 0)
    }

    /// 查询当前 Job 内仍处于活动状态的进程数量。
    pub fn active_processes(&self) -> io::Result<u32> {
        let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { std::mem::zeroed() };
        let ok = unsafe {
            QueryInformationJobObject(
                self.handle.as_raw_handle(),
                JobObjectBasicAccountingInformation,
                &mut info as *mut _ as *mut _,
                std::mem::size_of_val(&info) as u32,
                std::ptr::null_mut(),
            )
        };
        win_ok(ok)?;
        Ok(info.ActiveProcesses)
    }
}

/// 非 Windows 平台下的空操作 `ProcessJob` 占位实现，保持跨平台接口一致。
#[cfg(not(windows))]
pub struct ProcessJob;

#[cfg(not(windows))]
impl ProcessJob {
    /// 非 Windows 平台无需绑定内核 Job Object，直接返回成功占位句柄。
    pub fn attach_current_process() -> Result<Self, String> { Ok(Self) }
}

/// 绑定在独立 `KILL_ON_JOB_CLOSE` Job Object 内的托管子进程树。
pub struct JobChild {
    child: Child,
    #[cfg(windows)]
    job: ProcessJob,
}

impl JobChild {
    /// 静默拉起子进程并原子绑定到独立 Job Object（Windows 下先挂起创建、绑 Job 后再恢复主线程，零竞态）。
    pub fn spawn(command: &mut Command) -> Result<Self, String> {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let job = ProcessJob::create_kill_on_close()?;
            command.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
            let mut child = command.spawn().map_err(|e| format!("静默拉起子进程失败：{e}"))?;
            let attach_res = job
                .assign(child.as_raw_handle())
                .map_err(|e| format!("AssignProcessToJobObject 失败：{e}"))
                .and_then(|()| resume_initial_thread(child.id()));
            if let Err(err) = attach_res {
                let _ = (job.terminate(), child.kill(), child.wait());
                return Err(err);
            }
            Ok(Self { child, job })
        }
        #[cfg(not(windows))]
        {
            let child = command.spawn().map_err(|e| format!("拉起子进程失败：{e}"))?;
            Ok(Self { child })
        }
    }

    /// 返回根子进程 PID。
    pub fn pid(&self) -> u32 { self.child.id() }

    /// 非阻塞检查根子进程是否已经退出。
    pub fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> { self.child.try_wait() }

    /// 终止整棵受托管子进程树并回收根子进程句柄。
    pub fn terminate(&mut self) -> io::Result<()> {
        #[cfg(windows)]
        {
            let res = self.job.terminate();
            let _ = self.child.wait();
            res
        }
        #[cfg(not(windows))]
        {
            if self.child.try_wait()?.is_some() { return Ok(()); }
            let res = self.child.kill();
            let _ = self.child.wait();
            res
        }
    }

    /// 检查整个 Job 内是否已没有任何残留进程。
    pub fn is_drained(&mut self) -> io::Result<bool> {
        if self.child.try_wait()?.is_none() { return Ok(false); }
        #[cfg(windows)]
        { self.job.is_empty() }
        #[cfg(not(windows))]
        { Ok(true) }
    }
}

impl Drop for JobChild {
    fn drop(&mut self) {
        if let Ok(None) = self.child.try_wait() { let _ = self.terminate(); }
    }
}

/// 恢复以 `CREATE_SUSPENDED` 创建的进程初始线程。
#[cfg(windows)]
fn resume_initial_thread(pid: u32) -> Result<(), String> {
    let raw = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) };
    if raw == INVALID_HANDLE_VALUE {
        return Err(format!("读取线程快照失败：{}", io::Error::last_os_error()));
    }
    let snapshot = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut entry: THREADENTRY32 = unsafe { std::mem::zeroed() };
    entry.dwSize = std::mem::size_of_val(&entry) as u32;
    let mut has_next = unsafe { Thread32First(snapshot.as_raw_handle(), &mut entry) };
    while has_next != 0 {
        if entry.th32OwnerProcessID == pid {
            let t = unsafe { OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID) };
            if t.is_null() {
                return Err(format!("打开初始线程失败：{}", io::Error::last_os_error()));
            }
            let thread = unsafe { OwnedHandle::from_raw_handle(t) };
            let prev = unsafe { ResumeThread(thread.as_raw_handle()) };
            if prev == u32::MAX { return Err(format!("恢复初始线程失败：{}", io::Error::last_os_error())); }
            if prev != 1 { return Err(format!("子进程初始线程挂起计数异常：{prev}")); }
            return Ok(());
        }
        has_next = unsafe { Thread32Next(snapshot.as_raw_handle(), &mut entry) };
    }
    Err(format!("未找到 PID={pid} 的可恢复初始线程"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn job_object_terminates_multi_level_process_tree_silently() {
        let mut cmd = Command::new("cmd.exe");
        // 启动两级子进程树（父 cmd -> 子 cmd -> 回环 ping 等待），测试内核级整树清零且无黑框、无监听端口。
        cmd.args(["/d", "/c", "cmd.exe /d /c ping -n 10 127.0.0.1 >nul"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        let mut job_child = JobChild::spawn(&mut cmd).expect("spawn JobChild");
        assert!(job_child.pid() > 0);
        std::thread::sleep(std::time::Duration::from_millis(150));
        assert!(job_child.try_wait().expect("try_wait").is_none(), "子进程树在终止前应保持存活");
        assert!(job_child.job.active_processes().expect("active_processes") >= 1, "Job Object 中应包含至少 1 个活跃进程");
        job_child.terminate().expect("terminate JobChild");
        // 等待 OS 内核回收整个 Job 进程树
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        let drained = loop {
            if job_child.is_drained().unwrap_or(false) { break true; }
            if std::time::Instant::now() >= deadline { break false; }
            std::thread::sleep(std::time::Duration::from_millis(50));
        };
        assert!(drained, "TerminateJobObject 后整个进程树应被彻底清零");
    }
}
