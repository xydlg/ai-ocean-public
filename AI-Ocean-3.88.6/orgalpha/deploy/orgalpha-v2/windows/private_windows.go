package main

import (
	"fmt"
	"os"
	"path/filepath"
	"unsafe"

	"golang.org/x/sys/windows"
)

func storageCommand() {
	if len(os.Args) != 4 || !privateStorage(os.Args[2], os.Args[3]) {
		os.Exit(1)
	}
	fmt.Print("private")
	os.Exit(0)
}

func attributes(path string) (uint32, error) {
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return 0, err
	}
	return windows.GetFileAttributes(p)
}

func privateStorage(kind, path string) bool {
	directory := kind == "directory"
	create := kind == "new-file"
	if (!directory && kind != "file" && !create) || !filepath.IsAbs(path) || len(filepath.VolumeName(path)) != 2 || filepath.Clean(path) != path {
		return false
	}
	for parent := filepath.Dir(path); ; parent = filepath.Dir(parent) {
		a, err := attributes(parent)
		if err != nil || a&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 || a&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
			return false
		}
		if filepath.Dir(parent) == parent {
			break
		}
	}
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return false
	}
	sid := user.User.Sid
	a, err := attributes(path)
	if create && (err != windows.ERROR_FILE_NOT_FOUND || !privateStorage("directory", filepath.Dir(path))) {
		return false
	}
	if (directory || create) && err == windows.ERROR_FILE_NOT_FOUND {
		key := sid.String()
		flags := "OICI"
		if create {
			flags = ""
		}
		acl, aclErr := windows.SecurityDescriptorFromString("O:" + key + "D:P(A;" + flags + ";FA;;;" + key + ")")
		if aclErr != nil {
			return false
		}
		attrs := windows.SecurityAttributes{SecurityDescriptor: acl}
		attrs.Length = uint32(unsafe.Sizeof(attrs))
		p, pathErr := windows.UTF16PtrFromString(path)
		if pathErr != nil {
			return false
		}
		if create {
			file, fileErr := windows.CreateFile(p, windows.GENERIC_WRITE, 0, &attrs, windows.CREATE_NEW, windows.FILE_ATTRIBUTE_NORMAL, 0)
			if fileErr != nil || windows.CloseHandle(file) != nil {
				return false
			}
		} else if err = windows.CreateDirectory(p, &attrs); err != nil && err != windows.ERROR_ALREADY_EXISTS {
			return false
		}
		a, err = attributes(path)
	}
	if err != nil || a&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 || (a&windows.FILE_ATTRIBUTE_DIRECTORY != 0) != directory {
		return false
	}
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return false
	}
	owner, _, err := sd.Owner()
	if err != nil || owner == nil || !owner.Equals(sid) {
		return false
	}
	acl, _, err := sd.DACL()
	if err != nil || acl == nil || acl.AceCount != 1 {
		return false
	}
	var rule *windows.ACCESS_ALLOWED_ACE
	if windows.GetAce(acl, 0, &rule) != nil || rule == nil || rule.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE {
		return false
	}
	const fullControl = windows.ACCESS_MASK(0x1f01ff)
	if rule.Mask != fullControl || !(*windows.SID)(unsafe.Pointer(&rule.SidStart)).Equals(sid) {
		return false
	}
	if !directory {
		return rule.Header.AceFlags & ^uint8(windows.INHERITED_ACE) == 0
	}
	control, _, err := sd.Control()
	return err == nil && control&windows.SE_DACL_PROTECTED != 0 && rule.Header.AceFlags == windows.CONTAINER_INHERIT_ACE|windows.OBJECT_INHERIT_ACE
}
