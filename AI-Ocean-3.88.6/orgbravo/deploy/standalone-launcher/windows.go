package main

import (
	"bufio"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"
	"unsafe"
)

const (
	createSuspended       = 0x00000004
	createNewProcessGroup = 0x00000200
	ctrlBreakEvent        = 1
	jobExtendedLimits     = 9
	jobKillOnClose        = 0x00002000
)

var (
	kernel32                = syscall.NewLazyDLL("kernel32.dll")
	setConsoleOutputCP      = kernel32.NewProc("SetConsoleOutputCP")
	setConsoleTitle         = kernel32.NewProc("SetConsoleTitleW")
	createJobObject         = kernel32.NewProc("CreateJobObjectW")
	setJobObjectInformation = kernel32.NewProc("SetInformationJobObject")
	assignProcessToJob      = kernel32.NewProc("AssignProcessToJobObject")
	resumeThread            = kernel32.NewProc("ResumeThread")
	generateConsoleEvent    = kernel32.NewProc("GenerateConsoleCtrlEvent")
)

// The layouts match the x64 Win32 JOBOBJECT_EXTENDED_LIMIT_INFORMATION ABI.
type basicLimits struct {
	perProcessUserTime int64
	perJobUserTime     int64
	flags              uint32
	minimumWorkingSet  uintptr
	maximumWorkingSet  uintptr
	activeProcesses    uint32
	affinity           uintptr
	priorityClass      uint32
	schedulingClass    uint32
}

type extendedLimits struct {
	basic             basicLimits
	ioCounters        [6]uint64
	processMemory     uintptr
	jobMemory         uintptr
	peakProcessMemory uintptr
	peakJobMemory     uintptr
}

func newJob() (syscall.Handle, error) {
	job, _, err := createJobObject.Call(0, 0)
	if job == 0 {
		return 0, err
	}
	limits := extendedLimits{basic: basicLimits{flags: jobKillOnClose}}
	ok, _, err := setJobObjectInformation.Call(job, jobExtendedLimits, uintptr(unsafe.Pointer(&limits)), unsafe.Sizeof(limits))
	if ok == 0 {
		syscall.CloseHandle(syscall.Handle(job))
		return 0, err
	}
	return syscall.Handle(job), nil
}

func startClient(root string, job syscall.Handle) (syscall.ProcessInformation, error) {
	var child syscall.ProcessInformation
	if err := os.Unsetenv("NODE_OPTIONS"); err != nil {
		return child, err
	}
	if err := os.Unsetenv("NODE_PATH"); err != nil {
		return child, err
	}
	if err := os.Setenv("AI_OCEAN_STANDALONE", "1"); err != nil {
		return child, err
	}
	node := filepath.Join(root, "runtime", "win-x64", "node.exe")
	entry := filepath.Join(root, "src", "standalone", "client.mjs")
	app, err := syscall.UTF16PtrFromString(node)
	if err != nil {
		return child, err
	}
	args, err := syscall.UTF16PtrFromString(syscall.EscapeArg(node) + " " + syscall.EscapeArg(entry))
	if err != nil {
		return child, err
	}
	dir, err := syscall.UTF16PtrFromString(root)
	if err != nil {
		return child, err
	}
	var startup syscall.StartupInfo
	startup.Cb = uint32(unsafe.Sizeof(startup))
	// Assign a suspended process before any of its descendants can escape the job.
	err = syscall.CreateProcess(app, args, nil, nil, false, createSuspended|createNewProcessGroup, nil, dir, &startup, &child)
	if err != nil {
		return child, err
	}
	defer syscall.CloseHandle(child.Thread)
	if ok, _, err := assignProcessToJob.Call(uintptr(job), uintptr(child.Process)); ok == 0 {
		syscall.TerminateProcess(child.Process, 1)
		syscall.CloseHandle(child.Process)
		return child, err
	}
	if result, _, err := resumeThread.Call(uintptr(child.Thread)); uint32(result) == 0xffffffff {
		syscall.CloseHandle(child.Process)
		return child, err
	}
	return child, nil
}

func supervise(root string) (uint32, error) {
	job, err := newJob()
	if err != nil {
		return 1, err
	}
	defer func() {
		if job != 0 {
			syscall.CloseHandle(job)
		}
	}()
	stop := make(chan os.Signal, 2)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(stop)
	child, err := startClient(root, job)
	if err != nil {
		return 1, err
	}
	defer syscall.CloseHandle(child.Process)
	done := make(chan error, 1)
	go func() {
		state, err := syscall.WaitForSingleObject(child.Process, syscall.INFINITE)
		if err == nil && state != syscall.WAIT_OBJECT_0 {
			err = errors.New("无法等待本机程序退出")
		}
		done <- err
	}()
	select {
	case err = <-done:
	case <-stop:
		generateConsoleEvent.Call(ctrlBreakEvent, uintptr(child.ProcessId))
		select {
		case <-done:
			return 0, nil
		case <-stop:
		case <-time.After(3500 * time.Millisecond):
		}
		// Closing the job ends the whole process tree. Finish the wait before releasing the process handle.
		if err = syscall.CloseHandle(job); err != nil {
			return 1, err
		}
		job = 0
		<-done
		return 0, nil
	}
	if err != nil {
		return 1, err
	}
	var code uint32
	err = syscall.GetExitCodeProcess(child.Process, &code)
	return code, err
}

func main() {
	setConsoleOutputCP.Call(65001)
	title, _ := syscall.UTF16PtrFromString("AI-Ocean 1.01")
	setConsoleTitle.Call(uintptr(unsafe.Pointer(title)))
	fmt.Println("AI-Ocean 1.01 正在启动本机看板…")
	fmt.Println("退出请按 Ctrl+C。关闭程序会停止本机托管，已开启的广告仍会投放。")
	executable, err := os.Executable()
	code := uint32(1)
	if err == nil {
		code, err = supervise(filepath.Dir(executable))
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "启动失败。请完整解压后重新打开。系统错误：%v\n", err)
	} else if code != 0 {
		fmt.Fprintf(os.Stderr, "本机程序已退出（退出码 %d）。请查看上方提示。\n", code)
	}
	if err != nil || code != 0 {
		fmt.Fprint(os.Stderr, "按回车键关闭。")
		_, _ = bufio.NewReader(os.Stdin).ReadString('\n')
	}
	os.Exit(int(code))
}
