package device

import (
	"io/fs"
	"syscall"
	"time"
)

// LastTouched is the newest time on a file: changed, read, or placed on this disk.
// The change time alone is not enough, because a file unpacked today can carry a date from years ago.
func LastTouched(fi fs.FileInfo) time.Time {
	t := fi.ModTime()
	if s, ok := fi.Sys().(*syscall.Stat_t); ok {
		for _, f := range []syscall.Timespec{s.Ctimespec, s.Atimespec} {
			if x := time.Unix(f.Unix()); x.After(t) {
				t = x
			}
		}
	}
	return t
}
