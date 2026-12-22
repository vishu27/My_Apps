package agent

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/vishu27/My_Apps/ZeroWait/agent/internal/device"
)

// Limits from the spec: one action never moves more than this without asking.
const (
	maxFiles      = 5000
	maxBytes      = 20 << 30
	tempMaxAge    = 7 * 24 * time.Hour
	quarantineAge = 72 * time.Hour
	quarantineDir = ".zerowait-quarantine"
	demoDir       = "ZeroWaitDemo"
)

// Batch is a set of files moved aside together, so they can be put back together.
type Batch struct {
	ID    string    `json:"id"`
	Root  string    `json:"root"`
	Files []string  `json:"files"` // slash paths relative to Root; the index is the name in quarantine
	Bytes int64     `json:"bytes"`
	At    time.Time `json:"at"`
}

// openTemp opens a temp folder so that every later file operation is confined to it.
// It refuses anything that does not look like a temp folder, whatever TMP or TMPDIR says.
func openTemp(dir string) (*os.Root, string, error) {
	real, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return nil, "", err
	}
	switch strings.ToLower(filepath.Base(real)) {
	case "temp", "tmp", "t":
	default:
		// Windows gives each session its own numbered folder inside Temp.
		if !strings.EqualFold(filepath.Base(filepath.Dir(real)), "temp") {
			return nil, "", fmt.Errorf("%s is not a temporary folder", real)
		}
	}
	r, err := os.OpenRoot(real)
	return r, real, err
}

type candidate struct {
	path string
	size int64
}

// oldTemp lists ordinary files that nothing has touched for a week. It never follows links.
func oldTemp(r *os.Root, demoOnly bool, now time.Time) (list []candidate, bytes int64) {
	start := "."
	if demoOnly {
		start = demoDir
	}
	_ = fs.WalkDir(r.FS(), start, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			if d != nil && d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if d.IsDir() {
			if p == quarantineDir {
				return fs.SkipDir
			}
			return nil
		}
		if !d.Type().IsRegular() {
			return nil
		}
		fi, err := d.Info()
		if err != nil {
			return nil
		}
		touched := device.LastTouched(fi)
		if strings.HasPrefix(p, demoDir+"/") {
			touched = fi.ModTime() // demo files are created today with an old date on purpose
		}
		if now.Sub(touched) < tempMaxAge {
			return nil
		}
		if len(list) >= maxFiles || bytes+fi.Size() > maxBytes {
			return fs.SkipAll
		}
		list = append(list, candidate{p, fi.Size()})
		bytes += fi.Size()
		return nil
	})
	return
}

// quarantine moves old temp files aside. Files that are in use are left where they are.
func quarantine(dir, id string, demoOnly bool, now time.Time) (Batch, error) {
	r, real, err := openTemp(dir)
	if err != nil {
		return Batch{}, err
	}
	defer r.Close()
	b := Batch{ID: id, Root: real, At: now}
	list, _ := oldTemp(r, demoOnly, now)
	if len(list) == 0 {
		return b, nil
	}
	q := path.Join(quarantineDir, id)
	if err := r.MkdirAll(q, 0o700); err != nil {
		return b, err
	}
	for _, c := range list {
		if r.Rename(c.path, path.Join(q, fmt.Sprint(len(b.Files)))) == nil {
			b.Files = append(b.Files, c.path)
			b.Bytes += c.size
		}
	}
	return b, nil
}

// restore puts a batch back. A file that exists again in the old place is not overwritten.
func (b Batch) restore() (restored int, err error) {
	r, _, err := openTemp(b.Root)
	if err != nil {
		return 0, err
	}
	defer r.Close()
	q := path.Join(quarantineDir, b.ID)
	for i, p := range b.Files {
		if _, err := r.Lstat(p); err == nil {
			continue
		}
		_ = r.MkdirAll(path.Dir(p), 0o700)
		if r.Rename(path.Join(q, fmt.Sprint(i)), p) == nil {
			restored++
		}
	}
	if restored == 0 && len(b.Files) > 0 {
		return 0, errors.New("the files are no longer in quarantine")
	}
	if restored == len(b.Files) {
		_ = r.RemoveAll(q)
	}
	return restored, nil
}

func (b Batch) purge() error {
	r, _, err := openTemp(b.Root)
	if err != nil {
		return err
	}
	defer r.Close()
	return r.RemoveAll(path.Join(quarantineDir, b.ID))
}
