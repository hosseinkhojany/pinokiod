// Ends everything a program started, also what it started indirectly and also when it crashed.
//
// Windows does not end child processes with their parent. A job object does: all that a process in it
// starts belongs to it too, and Windows ends them all when the last handle to the job is closed. We
// hold the only handle, so this also happens when Pinokio itself crashes.
// shortcut: Windows only. Before macOS or Linux get the AI Agent, they need something like it.
const EXTENDED_LIMITS = 9 // JobObjectExtendedLimitInformation
const LIMITS_SIZE = 144 // of JOBOBJECT_EXTENDED_LIMIT_INFORMATION on 64-bit Windows
const LIMIT_FLAGS_AT = 16
const KILL_ON_JOB_CLOSE = 0x2000
const SET_QUOTA_AND_TERMINATE = 0x0100 | 0x0001

let api
function windows() {
  if (api) return api
  const kernel32 = require("koffi").load("kernel32.dll")
  api = {
    createJob: kernel32.func("void * __stdcall CreateJobObjectW(void *attributes, const str16 *name)"),
    setInformation: kernel32.func("int __stdcall SetInformationJobObject(void *job, int kind, void *information, uint32_t size)"),
    assign: kernel32.func("int __stdcall AssignProcessToJobObject(void *job, void *process)"),
    openProcess: kernel32.func("void * __stdcall OpenProcess(uint32_t access, int inherit, uint32_t pid)"),
    close: kernel32.func("int __stdcall CloseHandle(void *handle)"),
    lastError: kernel32.func("uint32_t __stdcall GetLastError()"),
  }
  return api
}

// Call it right after spawn(), before the program can start others. Gives back end(). Throws when it
// can't be done: the caller must not use the program then.
function own(pid) {
  if (process.platform !== "win32") return () => {}
  const { createJob, setInformation, assign, openProcess, close, lastError } = windows()
  const failed = (what) => new Error(`${what} failed with Windows error ${lastError()}`)
  const job = createJob(null, null) // no attributes: no other process gets this handle
  if (!job) throw failed("CreateJobObject")
  let open = true
  const end = () => {
    if (open) close(job)
    open = false
  }
  try {
    const limits = Buffer.alloc(LIMITS_SIZE)
    limits.writeUInt32LE(KILL_ON_JOB_CLOSE, LIMIT_FLAGS_AT)
    if (!setInformation(job, EXTENDED_LIMITS, limits, LIMITS_SIZE)) throw failed("SetInformationJobObject")
    const handle = openProcess(SET_QUOTA_AND_TERMINATE, 0, pid)
    if (!handle) throw failed("OpenProcess")
    const error = assign(job, handle) ? null : failed("AssignProcessToJobObject")
    close(handle)
    if (error) throw error
  } catch (error) {
    end()
    throw error
  }
  return end
}

module.exports = own
