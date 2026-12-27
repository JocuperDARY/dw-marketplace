# Dot-source to expose Invoke-BridgeProcess. No shell interpretation or output echo.
function ConvertTo-BridgeWindowsArgument {
    param([AllowEmptyString()][string]$Value)
    if ($Value.Length -eq 0) { return '""' }
    if ($Value -notmatch '[\s"]') { return $Value }
    $builder = New-Object System.Text.StringBuilder
    [void]$builder.Append('"')
    $slashes = 0
    foreach ($character in $Value.ToCharArray()) {
        if ($character -eq '\') { $slashes++; continue }
        if ($character -eq '"') {
            [void]$builder.Append('\' * (2 * $slashes + 1))
            [void]$builder.Append('"')
        } else {
            if ($slashes -gt 0) { [void]$builder.Append('\' * $slashes) }
            [void]$builder.Append($character)
        }
        $slashes = 0
    }
    if ($slashes -gt 0) { [void]$builder.Append('\' * (2 * $slashes)) }
    [void]$builder.Append('"')
    return $builder.ToString()
}

function Assert-BridgeDirectory {
    param([string]$Path)
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    if (-not $item.PSIsContainer) { throw 'Bridge process directory is not a directory.' }
    while ($null -ne $item) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Bridge process refuses reparse ancestry.' }
        $item = $item.Parent
    }
}

function Open-BridgeOutputStream {
    param([string]$Path)
    return [IO.File]::Open($Path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::Read)
}

# .NET's redirected pipes can require the LOCAL SID. Use anonymous Win32
# pipes and pass only the three standard handles to this child.
if (-not ('BridgeWin32ProcessLauncher' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

public sealed class BridgeWin32ProcessLauncher : IDisposable {
    const uint HANDLE_FLAG_INHERIT = 1, STARTF_USESTDHANDLES = 0x100;
    const uint EXTENDED_STARTUPINFO_PRESENT = 0x80000, CREATE_NO_WINDOW = 0x08000000, CREATE_UNICODE_ENVIRONMENT = 0x400;
    const uint CREATE_SUSPENDED = 4, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
    const int JobObjectBasicAccountingInformation = 1, JobObjectAssociateCompletionPortInformation = 7;
    const int JobObjectExtendedLimitInformation = 9;
    const uint JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO = 4;
    // Unrelated bInheritHandles=true launches without a handle list in this
    // host process can still inherit handles if they do not take this lock.
    static readonly object LaunchLock = new object();
    const uint WAIT_OBJECT_0 = 0, WAIT_TIMEOUT = 258, INFINITE = 0xffffffff;
    static readonly IntPtr PROC_THREAD_ATTRIBUTE_JOB_LIST = new IntPtr(0x2000d);
    static readonly IntPtr PROC_THREAD_ATTRIBUTE_HANDLE_LIST = new IntPtr(0x20002);

    [StructLayout(LayoutKind.Sequential)]
    struct SECURITY_ATTRIBUTES {
        public int length;
        public IntPtr descriptor;
        public int inherit;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct STARTUPINFOEX {
        public int cb;
        public IntPtr reserved, desktop, title;
        public uint x, y, width, height, columns, rows, fill, flags;
        public ushort show, reservedSize;
        public IntPtr reservedBytes, stdin, stdout, stderr, attributes;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION {
        public IntPtr process, thread;
        public int processId, threadId;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct IO_COUNTERS {
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    sealed class SafeJobHandle : SafeHandleZeroOrMinusOneIsInvalid {
        public SafeJobHandle() : base(true) { }
        protected override bool ReleaseHandle() { return CloseHandle(handle); }
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION {
        public long TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime;
        public uint TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_ASSOCIATE_COMPLETION_PORT {
        public IntPtr CompletionKey, CompletionPort;
    }

    sealed class SafeCompletionPortHandle : SafeHandleZeroOrMinusOneIsInvalid {
        public SafeCompletionPortHandle() : base(true) { }
        protected override bool ReleaseHandle() { return CloseHandle(handle); }
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern SafeCompletionPortHandle CreateIoCompletionPort(IntPtr file, IntPtr existing, UIntPtr key, uint threads);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(SafeJobHandle job, int infoClass,
        ref JOBOBJECT_ASSOCIATE_COMPLETION_PORT association, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(SafeJobHandle job, int infoClass,
        out JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting, int size, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetQueuedCompletionStatus(SafeCompletionPortHandle port, out uint code,
        out UIntPtr key, out IntPtr overlapped, uint milliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CreatePipe(out SafeFileHandle read, out SafeFileHandle write, ref SECURITY_ATTRIBUTES sa, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetHandleInformation(SafeFileHandle handle, uint mask, uint flags);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern SafeFileHandle CreateFileW(string name, uint access, uint share, ref SECURITY_ATTRIBUTES sa,
        uint creation, uint attributes, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value,
        IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport("kernel32.dll")]
    static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern uint SearchPathW(string path, string file, string extension, int capacity, StringBuilder result, IntPtr part);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern bool CreateProcessW(string application, StringBuilder command, IntPtr processAttributes,
        IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string cwd,
        ref STARTUPINFOEX startup, out PROCESS_INFORMATION info);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(SafeJobHandle job, int infoClass,
        ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits, int size);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern SafeJobHandle CreateJobObjectW(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(SafeJobHandle job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateJobObject(SafeJobHandle job, uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(SafeProcessHandle process, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr process, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(SafeProcessHandle process, out int code);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateProcess(SafeProcessHandle process, uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")]
    static extern bool CancelIoEx(SafeFileHandle file, IntPtr overlapped);

    SafeProcessHandle process;
    SafeFileHandle outputRead, errorRead;
    SafeJobHandle job;
    SafeCompletionPortHandle iocp;
    public FileStream StandardOutput { get; private set; }
    public FileStream StandardError { get; private set; }

    // Resolve native executables in the launching process's context, without
    // binding PowerShell aliases, functions or scripts to the supplied name.
    public static string ResolveExecutable(string file) {
        if (file.IndexOf('\0') >= 0) throw new ArgumentException();
        var path = new StringBuilder(32768);
        uint length = SearchPathW(null, file, ".exe", path.Capacity, path, IntPtr.Zero);
        if (length == 0 || length >= path.Capacity) throw new Win32Exception();
        return path.ToString();
    }

    static FileStream Pipe(ref SECURITY_ATTRIBUTES sa, out SafeFileHandle read, out SafeFileHandle write) {
        if (!CreatePipe(out read, out write, ref sa, 0)) throw new Win32Exception();
        try {
            return new FileStream(read, FileAccess.Read, 65536, false);
        } catch {
            read.Dispose();
            throw;
        }
    }

    public void Start(string application, string command, string cwd) {
        if (command.IndexOf('\0') >= 0) throw new ArgumentException();
        var sa = new SECURITY_ATTRIBUTES { length = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), inherit = 0 };
        try {
            lock (LaunchLock) {
                SafeFileHandle input = null, output = null, error = null;
                try {
                    StandardOutput = Pipe(ref sa, out outputRead, out output);
                    StandardError = Pipe(ref sa, out errorRead, out error);
                    input = CreateFileW("NUL", 0x80000000, 3, ref sa, 3, 0x80, IntPtr.Zero);
                    if (input.IsInvalid) throw new Win32Exception();
                    var startup = new STARTUPINFOEX {
                        cb = Marshal.SizeOf(typeof(STARTUPINFOEX)), flags = STARTF_USESTDHANDLES,
                        stdin = input.DangerousGetHandle(), stdout = output.DangerousGetHandle(), stderr = error.DangerousGetHandle()
                    };
                    if (!SetHandleInformation(input, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) ||
                        !SetHandleInformation(output, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) ||
                        !SetHandleInformation(error, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)) throw new Win32Exception();
                    Launch(application, command, cwd, ref startup);
                } finally {
                    // Close all inheritable parent copies before the next launch.
                    if (input != null) input.Dispose();
                    if (output != null) output.Dispose();
                    if (error != null) error.Dispose();
                }
            }
        } catch {
            Dispose();
            throw;
        }
    }

    void Launch(string application, string command, string cwd, ref STARTUPINFOEX startup) {
        IntPtr size = IntPtr.Zero, handles = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
        if (size == IntPtr.Zero) throw new Win32Exception();
        startup.attributes = Marshal.AllocHGlobal(size);
        bool initialized = false;
        try {
            initialized = InitializeProcThreadAttributeList(startup.attributes, 2, 0, ref size);
            if (!initialized) throw new Win32Exception();
            int bytes = 3 * IntPtr.Size;
            handles = Marshal.AllocHGlobal(bytes + IntPtr.Size);
            Marshal.Copy(new IntPtr[] { startup.stdin, startup.stdout, startup.stderr }, 0, handles, 3);
            if (!UpdateProcThreadAttribute(startup.attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                handles, new IntPtr(bytes), IntPtr.Zero, IntPtr.Zero)) throw new Win32Exception();

            // Own this tree even when the host's outer job does not propagate.
            job = CreateJobObjectW(IntPtr.Zero, null);
            if (job.IsInvalid) throw new Win32Exception();
            var limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref limits,
                Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)))) throw new Win32Exception();

            iocp = CreateIoCompletionPort(new IntPtr(-1), IntPtr.Zero, UIntPtr.Zero, 1);
            if (iocp.IsInvalid) throw new Win32Exception();
            var assoc = new JOBOBJECT_ASSOCIATE_COMPLETION_PORT {
                CompletionKey = IntPtr.Zero, CompletionPort = iocp.DangerousGetHandle()
            };
            if (!SetInformationJobObject(job, JobObjectAssociateCompletionPortInformation, ref assoc,
                Marshal.SizeOf(typeof(JOBOBJECT_ASSOCIATE_COMPLETION_PORT)))) throw new Win32Exception();

            // Establish ownership in CreateProcessW too, in case the shell dies
            // between process creation and explicit assignment.
            IntPtr jobSlot = IntPtr.Add(handles, bytes);
            Marshal.WriteIntPtr(jobSlot, job.DangerousGetHandle());
            if (!UpdateProcThreadAttribute(startup.attributes, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
                jobSlot, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero)) throw new Win32Exception();

            PROCESS_INFORMATION info;
            if (!CreateProcessW(application, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero, true,
                EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED,
                IntPtr.Zero, cwd, ref startup, out info)) throw new Win32Exception();
            try {
                process = new SafeProcessHandle(info.process, true);
                if (!AssignProcessToJobObject(job, info.process)) throw new Win32Exception();
                uint count = ResumeThread(info.thread);
                if (count == uint.MaxValue) throw new Win32Exception();
                if (count != 1) throw new InvalidOperationException("Unexpected child suspend count.");
            } catch (Exception launchError) {
                // The raw handle is valid even if SafeProcessHandle construction failed.
                try {
                    if (!TerminateProcess(info.process, 1)) {
                        var error = new Win32Exception();
                        if (WaitForSingleObject(info.process, 0) != WAIT_OBJECT_0) throw error;
                    }
                    if (WaitForSingleObject(info.process, INFINITE) != WAIT_OBJECT_0) throw new Win32Exception();
                } catch (Exception cleanupError) {
                    throw new AggregateException(launchError, cleanupError);
                } finally {
                    if (process == null) CloseHandle(info.process);
                }
                throw;
            } finally {
                CloseHandle(info.thread);
            }
        } finally {
            if (initialized) DeleteProcThreadAttributeList(startup.attributes);
            Marshal.FreeHGlobal(handles);
            Marshal.FreeHGlobal(startup.attributes);
        }
    }

    public bool Wait(uint milliseconds) {
        switch (WaitForSingleObject(process, milliseconds)) {
            case WAIT_OBJECT_0: return true;
            case WAIT_TIMEOUT: return false;
            default: throw new Win32Exception();
        }
    }
    public int ExitCode {
        get {
            int code;
            if (!GetExitCodeProcess(process, out code)) throw new Win32Exception();
            return code;
        }
    }

    uint ActiveProcesses() {
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info;
        if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation, out info,
            Marshal.SizeOf(typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)), IntPtr.Zero)) throw new Win32Exception();
        return info.ActiveProcesses;
    }

    void WaitForJobEmpty(int timeoutMs) {
        var timer = System.Diagnostics.Stopwatch.StartNew();
        // Notifications can be missed. Confirm zero via accounting on a zero
        // message, on each short timeout and at the end of the deadline.
        while (ActiveProcesses() != 0) {
            long remaining = timeoutMs - timer.ElapsedMilliseconds;
            if (remaining <= 0) throw new TimeoutException("Bridge job still has active processes.");
            uint code;
            UIntPtr key;
            IntPtr overlapped;
            if (!GetQueuedCompletionStatus(iocp, out code, out key, out overlapped, (uint)Math.Min(100, remaining))) {
                int error = Marshal.GetLastWin32Error();
                if (error != WAIT_TIMEOUT) throw new Win32Exception(error);
            } else if (code == JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO && ActiveProcesses() == 0) {
                return;
            }
        }
    }

    void StopChild() {
        if (ActiveProcesses() == 0) return;
        Win32Exception jobError = null;
        if (!TerminateJobObject(job, 1)) {
            jobError = new Win32Exception();
            if (ActiveProcesses() == 0) return;
        }
        if (process != null && !process.IsClosed && !Wait(0) && !TerminateProcess(process, 1)) {
            var error = new Win32Exception();
            // Job termination can deny a second kill while exit is pending.
            if (!Wait(0) && (jobError != null || error.NativeErrorCode != 5)) throw error;
        }
        WaitForJobEmpty(5000);
        if (jobError != null) throw jobError;
    }

    public void CloseJob() {
        try {
            if (job != null && !job.IsInvalid && !job.IsClosed) StopChild();
        } finally {
            if (job != null) job.Dispose();
            if (iocp != null) iocp.Dispose();
            job = null;
            iocp = null;
        }
    }

    // The original failure has already prevented a receipt. If a write outlives
    // the cleanup wait, the copy retains its destination until it is safe to close.
    public static void DisposeAfterCopy(Task copy, Stream destination) {
        copy.ContinueWith(completed => {
            if (completed.IsFaulted) completed.Exception.Handle(error => true);
            try { destination.Dispose(); }
            catch (Exception) { /* No caller remains to receive a late close error. */ }
        }, TaskScheduler.Default);
    }

    public void Dispose() {
        try {
            CloseJob();
        } finally {
            if (process != null) process.Dispose();
            // Cancel pending reads before releasing the streams (best effort).
            if (outputRead != null && !outputRead.IsClosed && !outputRead.IsInvalid) CancelIoEx(outputRead, IntPtr.Zero);
            if (errorRead != null && !errorRead.IsClosed && !errorRead.IsInvalid) CancelIoEx(errorRead, IntPtr.Zero);
            try { if (StandardOutput != null) StandardOutput.Dispose(); }
            finally { if (StandardError != null) StandardError.Dispose(); }
        }
    }
}
'@
} elseif (-not [BridgeWin32ProcessLauncher].GetMethod('CloseJob')) {
    throw 'An older bridge launcher is loaded. Start a new PowerShell session before launching a child.'
}

function Invoke-BridgeProcess {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [AllowEmptyCollection()][AllowEmptyString()][string[]]$ArgumentList = @(),
        [Parameter(Mandatory = $true)][string]$WorkingDirectory,
        [Parameter(Mandatory = $true)][string]$OutputDirectory
    )
    $ErrorActionPreference = 'Stop'
    if (-not [IO.Path]::IsPathRooted($WorkingDirectory)) { throw 'WorkingDirectory must be absolute and canonical.' }
    $canonical = [IO.Path]::GetFullPath($WorkingDirectory)
    if ($canonical -ne $WorkingDirectory -or $canonical -notmatch '^(?:[A-Za-z]:\\|\\\\)') { throw 'WorkingDirectory must be absolute and canonical.' }
    Assert-BridgeDirectory $canonical
    if ([string]::IsNullOrWhiteSpace($OutputDirectory) -or [IO.Path]::IsPathRooted($OutputDirectory)) { throw 'OutputDirectory must be a new relative directory.' }
    $segments = $OutputDirectory -split '[\\/]'
    foreach ($segment in $segments) {
        if ([string]::IsNullOrWhiteSpace($segment) -or $segment -eq '.' -or $segment -eq '..' -or $segment -match '[<>:"|?*]' -or $segment -match '[. ]$') { throw 'Invalid OutputDirectory segment.' }
    }
    $outputPath = $canonical
    for ($index = 0; $index -lt $segments.Count; $index++) {
        $outputPath = Join-Path $outputPath $segments[$index]
        if (Test-Path -LiteralPath $outputPath) {
            Assert-BridgeDirectory $outputPath
            if ($index -eq $segments.Count - 1) { throw 'OutputDirectory already exists.' }
        } else {
            # No -Force: reject a competing creator instead of merging output.
            New-Item -ItemType Directory -Path $outputPath -ErrorAction Stop | Out-Null
            Assert-BridgeDirectory $outputPath
        }
    }
    $stdoutPath = Join-Path $outputPath 'stdout.log'
    $stderrPath = Join-Path $outputPath 'stderr.log'
    $stdout = $null; $stderr = $null; $process = $null; $receipt = $null
    $stdoutCopy = $null; $stderrCopy = $null
    $hadError = $false
    try {
        $stdout = Open-BridgeOutputStream $stdoutPath
        $stderr = Open-BridgeOutputStream $stderrPath
        $executable = [BridgeWin32ProcessLauncher]::ResolveExecutable($FilePath)
        $quoted = foreach ($argument in (@($executable) + $ArgumentList)) {
            ConvertTo-BridgeWindowsArgument ([string]$argument)
        }
        $process = New-Object BridgeWin32ProcessLauncher
        $startedAt = [DateTimeOffset]::UtcNow.ToString('o')
        $process.Start($executable, ($quoted -join ' '), $canonical)
        $stdoutCopy = $process.StandardOutput.CopyToAsync($stdout)
        $stderrCopy = $process.StandardError.CopyToAsync($stderr)
        while (-not $process.Wait(100)) {
            if ($stdoutCopy.IsFaulted -or $stderrCopy.IsFaulted -or $stdoutCopy.IsCanceled -or $stderrCopy.IsCanceled) { throw 'Bridge child output transfer failed.' }
        }
        $exitCode = $process.ExitCode
        # Descendants may still hold writers. Reap them before waiting for EOF.
        $process.CloseJob()
        $copies = [Threading.Tasks.Task[]]@($stdoutCopy, $stderrCopy)
        while (-not [Threading.Tasks.Task]::WaitAll($copies, 100)) {
            if ($stdoutCopy.IsFaulted -or $stderrCopy.IsFaulted -or $stdoutCopy.IsCanceled -or $stderrCopy.IsCanceled) { throw 'Bridge child output transfer failed.' }
        }
        [void]$stdoutCopy.GetAwaiter().GetResult()
        [void]$stderrCopy.GetAwaiter().GetResult()
        $stdout.Flush(); $stderr.Flush()
        $receipt = [pscustomobject]@{
            exitCode = $exitCode
            startedAt = $startedAt
            endedAt = [DateTimeOffset]::UtcNow.ToString('o')
            stdoutPath = $stdoutPath
            stderrPath = $stderrPath
        }
    } catch [System.Management.Automation.PipelineStoppedException] {
        $hadError = $true
        throw
    } catch {
        $hadError = $true
        # Avoid exposing launch exception messages containing command data.
        throw 'Bridge child process or output transfer failed; no successful receipt was produced.'
    } finally {
        $cleanupError = $null
        try { if ($null -ne $process) { $process.Dispose() } }
        catch { $cleanupError = $_ }

        # A fault on one stream can leave a write in flight on the other.
        foreach ($copy in @($stdoutCopy, $stderrCopy)) {
            if ($null -ne $copy) {
                try { [void]$copy.Wait(5000) } catch [System.AggregateException] { }
            }
        }
        $stdoutDone = $null -eq $stdoutCopy -or $stdoutCopy.IsCompleted
        $stderrDone = $null -eq $stderrCopy -or $stderrCopy.IsCompleted
        try {
            if (-not $stdoutDone) { [BridgeWin32ProcessLauncher]::DisposeAfterCopy($stdoutCopy, $stdout) }
            elseif ($null -ne $stdout) { $stdout.Dispose() }
        }
        catch { if ($null -eq $cleanupError) { $cleanupError = $_ } }
        try {
            if (-not $stderrDone) { [BridgeWin32ProcessLauncher]::DisposeAfterCopy($stderrCopy, $stderr) }
            elseif ($null -ne $stderr) { $stderr.Dispose() }
        }
        catch { if ($null -eq $cleanupError) { $cleanupError = $_ } }
        if (-not $hadError) {
            if (-not $stdoutDone -or -not $stderrDone) { throw 'Bridge child output transfer did not settle before cleanup.' }
            if ($null -ne $cleanupError) { throw $cleanupError }
        }
    }
    # Only publish a receipt after process and log handles were released.
    $receipt
}
