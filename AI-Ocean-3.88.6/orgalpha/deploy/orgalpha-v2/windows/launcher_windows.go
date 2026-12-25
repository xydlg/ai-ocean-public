package main

import (
	"bufio"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"unicode/utf16"
	"unsafe"

	"golang.org/x/sys/windows"
)

var version string
var title = "企业甲投放工作台 " + version

func wide(value string) *uint16 {
	ptr, _ := windows.UTF16PtrFromString(value)
	return ptr
}

type openFileName struct {
	size                         uint32
	owner, instance              uintptr
	filter, customFilter         *uint16
	customMax, filterIndex       uint32
	file                         *uint16
	fileMax                      uint32
	fileTitle                    *uint16
	titleMax                     uint32
	initialDir, title            *uint16
	flags                        uint32
	fileOffset, extension        uint16
	defaultExtension             *uint16
	data, hook, template, unused uintptr
	reserved, extraFlags         uint32
}

func chooseDevice() int {
	dll := windows.NewLazySystemDLL("comdlg32.dll")
	filter := utf16.Encode([]rune("企业甲设备配置 (*.json)\x00*.json\x00\x00"))
	file := make([]uint16, 32768)
	copy(file, utf16.Encode([]rune("client.json")))
	dialog := openFileName{
		filter: &filter[0], filterIndex: 1, file: &file[0], fileMax: uint32(len(file)),
		title: wide("企业甲投放工作台 · 选择管理员为本机签发的 client.json"),
		flags: 0x02000000 | 0x80000 | 0x1000 | 0x800 | 0x08 | 0x04,
	}
	dialog.size = uint32(unsafe.Sizeof(dialog))
	ok, _, _ := dll.NewProc("GetOpenFileNameW").Call(uintptr(unsafe.Pointer(&dialog)))
	if ok != 0 {
		fmt.Print(windows.UTF16ToString(file))
		return 0
	}
	if code, _, _ := dll.NewProc("CommDlgExtendedError").Call(); code != 0 {
		return 1
	}
	return 0
}

func openWorkbench(url string) {
	const prefix = "http://127.0.0.1:"
	port, err := strconv.ParseUint(strings.TrimPrefix(url, prefix), 10, 16)
	if err != nil || !strings.HasPrefix(url, prefix) || port == 0 || port == 4328 || port == 4338 {
		return
	}
	if err := windows.ShellExecute(0, wide("open"), wide(url), nil, nil, windows.SW_SHOWNORMAL); err != nil {
		fmt.Println("无法启动默认浏览器，请手动打开上方工作台地址。")
	}
}

func supervise(app string, args []string) error {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(job)
	var limits windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	_, err = windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits)))
	if err != nil {
		return err
	}

	for _, key := range []string{"NODE_OPTIONS", "NODE_PATH", "AI_OCEAN_STANDALONE", "AI_OCEAN_PUBLIC_20_CONFIG", "AI_OCEAN_ORGALPHA_20_CONFIG"} {
		os.Unsetenv(key)
	}
	node := filepath.Join(app, "runtime", "win-x64", "node.exe")
	script := filepath.Join(app, "scripts", "orgalpha-windows.mjs")
	cmd := exec.Command(node, append([]string{script}, args...)...)
	cmd.Dir, cmd.Stdin, cmd.Stderr = app, os.Stdin, os.Stderr
	out, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	defer out.Close()
	interrupt := make(chan os.Signal, 1)
	signal.Notify(interrupt, os.Interrupt)
	defer signal.Stop(interrupt)
	if err = cmd.Start(); err != nil {
		return err
	}
	process, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, uint32(cmd.Process.Pid))
	if err == nil {
		err = windows.AssignProcessToJobObject(job, process)
		windows.CloseHandle(process)
	}
	if err != nil {
		cmd.Process.Kill()
		cmd.Wait()
		return err
	}
	// 浏览器由作业外的父进程打开，关闭本机服务时保留用户已有的浏览器窗口。
	lines := bufio.NewScanner(out)
	for lines.Scan() {
		line := lines.Text()
		fmt.Println(line)
		if len(args) == 0 && strings.HasPrefix(line, "工作台地址  ") {
			openWorkbench(strings.TrimPrefix(line, "工作台地址  "))
		}
	}
	if lines.Err() != nil {
		cmd.Process.Kill()
	}
	return cmd.Wait()
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "--private-storage" {
		storageCommand()
	}
	runtime.LockOSThread()
	if windows.CoInitializeEx(0, windows.COINIT_APARTMENTTHREADED) == nil {
		defer windows.CoUninitialize()
	}
	if len(os.Args) == 2 && os.Args[1] == "--choose-device" {
		os.Exit(chooseDevice())
	}
	if len(os.Args) == 1 {
		windows.SetConsoleOutputCP(65001)
		windows.NewLazySystemDLL("kernel32.dll").NewProc("SetConsoleTitleW").Call(uintptr(unsafe.Pointer(wide(title))))
		windows.NewLazySystemDLL("shell32.dll").NewProc("SetCurrentProcessExplicitAppUserModelID").Call(uintptr(unsafe.Pointer(wide("AiOcean.Orgalpha.Workbench"))))
		fmt.Println(title)
	}
	exe, err := os.Executable()
	if err == nil {
		err = supervise(filepath.Join(filepath.Dir(exe), "app"), os.Args[1:])
	}
	if err != nil {
		if _, exited := err.(*exec.ExitError); !exited {
			fmt.Fprintln(os.Stderr, "无法启动企业甲投放工作台，请确认已完整解压 Windows x64 安装包。")
		}
		var mode uint32
		if len(os.Args) == 1 && windows.GetConsoleMode(windows.Stdin, &mode) == nil {
			fmt.Println("按回车键退出。")
			bufio.NewReader(os.Stdin).ReadString('\n')
		}
		os.Exit(1)
	}
}
