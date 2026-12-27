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
using Microsoft.Win32.SafeHandles;

public sealed class BridgeWin32ProcessLauncher : IDisposable {
    const uint HANDLE_FLAG_INHERIT = 1, STARTF_USESTDHANDLES = 0x100;
    const uint EXTENDED_STARTUPINFO_PRESENT = 0x80000, CREATE_NO_WINDOW = 0x08000000, CREATE_UNICODE_ENVIRONMENT = 0x400;
    const uint CREATE_SUSPENDED = 4, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
    const int JobObjectExtendedLimitInformation = 9;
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
            if (!SetHandleInformation(read, HANDLE_FLAG_INHERIT, 0)) throw new Win32Exception();
            return new FileStream(read, FileAccess.Read, 65536, false);
        } catch {
            read.Dispose();
            throw;
        }
    }

    public void Start(string application, string command, string cwd) {
        if (command.IndexOf('\0') >= 0) throw new ArgumentException();
        var sa = new SECURITY_ATTRIBUTES { length = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), inherit = 1 };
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
            Launch(application, command, cwd, ref startup);
        } catch {
            Dispose();
            throw;
        } finally {
            // Keeping a parent writer open would prevent the reader seeing EOF.
            if (input != null) input.Dispose();
            if (output != null) output.Dispose();
            if (error != null) error.Dispose();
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

    void StopChild() {
        if (Wait(0)) return;
        Win32Exception jobError = null;
        if (!TerminateJobObject(job, 1)) {
            jobError = new Win32Exception();
            if (Wait(0)) return;
        }
        if (!Wait(0) && !TerminateProcess(process, 1)) {
            var error = new Win32Exception();
            // Successful job termination can deny a second kill before the
            // process handle is signaled. Wait for the pending exit below.
            if (!Wait(0) && (jobError != null || error.NativeErrorCode != 5)) throw error;
        }
        Wait(INFINITE);
        if (jobError != null) throw jobError;
    }

    public void Dispose() {
        try {
            if (process != null && !process.IsClosed) StopChild();
        } finally {
            if (process != null) process.Dispose();
            // A descendant may still hold a writer after a normal child exit.
            if (job != null) job.Dispose();
            // Cancel pending reads before releasing the streams (best effort).
            if (outputRead != null && !outputRead.IsClosed && !outputRead.IsInvalid) CancelIoEx(outputRead, IntPtr.Zero);
            if (errorRead != null && !errorRead.IsClosed && !errorRead.IsInvalid) CancelIoEx(errorRead, IntPtr.Zero);
            try { if (StandardOutput != null) StandardOutput.Dispose(); }
            finally { if (StandardError != null) StandardError.Dispose(); }
        }
    }
}
'@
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
        # Keep delivering pipeline stops if a descendant holds a pipe after exit.
        $copies = [Threading.Tasks.Task[]]@($stdoutCopy, $stderrCopy)
        while (-not $process.Wait(100) -or -not [Threading.Tasks.Task]::WaitAll($copies, 100)) {
            if ($stdoutCopy.IsFaulted -or $stderrCopy.IsFaulted -or $stdoutCopy.IsCanceled -or $stderrCopy.IsCanceled) { throw 'Bridge child output transfer failed.' }
        }
        $stdout.Flush(); $stderr.Flush()
        $receipt = [pscustomobject]@{
            exitCode = $process.ExitCode
            startedAt = $startedAt
            endedAt = [DateTimeOffset]::UtcNow.ToString('o')
            stdoutPath = $stdoutPath
            stderrPath = $stderrPath
        }
    } catch [System.Management.Automation.PipelineStoppedException] {
        throw
    } catch {
        # Avoid exposing launch exception messages containing command data.
        throw 'Bridge child process or output transfer failed; no successful receipt was produced.'
    } finally {
        try {
            if ($null -ne $process) { $process.Dispose() }
        } finally {
            # Observe unfinished copies after closing the pipes. Preserve the
            # original launch, transfer or cancellation failure.
            foreach ($copy in @($stdoutCopy, $stderrCopy)) {
                if ($null -ne $copy) {
                    try { [void]$copy.Wait(100) } catch [System.AggregateException] { }
                }
            }
            try { if ($null -ne $stdout) { $stdout.Dispose() } }
            finally { if ($null -ne $stderr) { $stderr.Dispose() } }
        }
    }
    # Only publish a receipt after process and log handles were released.
    $receipt
}
