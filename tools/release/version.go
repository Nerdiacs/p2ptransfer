package main

import (
	"fmt"
	"os"
	"strconv"
	"strings"
)

// Version is a stable semantic version. Prerelease and build metadata are
// intentionally unsupported: "latest" must always identify a stable release.
type Version struct {
	Major uint64
	Minor uint64
	Patch uint64
}

func (v Version) String() string {
	return fmt.Sprintf("%d.%d.%d", v.Major, v.Minor, v.Patch)
}

func (v Version) Tag() string {
	return "v" + v.String()
}

func (v Version) Compare(other Version) int {
	if v.Major != other.Major {
		return compareUint(v.Major, other.Major)
	}
	if v.Minor != other.Minor {
		return compareUint(v.Minor, other.Minor)
	}
	return compareUint(v.Patch, other.Patch)
}

func compareUint(a, b uint64) int {
	switch {
	case a < b:
		return -1
	case a > b:
		return 1
	default:
		return 0
	}
}

func parseVersion(text string) (Version, error) {
	parts := strings.Split(text, ".")
	if len(parts) != 3 {
		return Version{}, fmt.Errorf("version %q must have three numeric components (MAJOR.MINOR.PATCH)", text)
	}
	var values [3]uint64
	for i, part := range parts {
		if part == "" {
			return Version{}, fmt.Errorf("version %q has an empty component", text)
		}
		if len(part) > 1 && part[0] == '0' {
			return Version{}, fmt.Errorf("version %q has a leading zero", text)
		}
		for _, r := range part {
			if r < '0' || r > '9' {
				return Version{}, fmt.Errorf("version %q must contain only digits and dots", text)
			}
		}
		n, err := strconv.ParseUint(part, 10, 64)
		if err != nil {
			return Version{}, fmt.Errorf("version %q is out of range", text)
		}
		values[i] = n
	}
	return Version{Major: values[0], Minor: values[1], Patch: values[2]}, nil
}

func parseTag(tag string) (Version, error) {
	if !strings.HasPrefix(tag, "v") {
		return Version{}, fmt.Errorf("tag %q must start with v", tag)
	}
	return parseVersion(strings.TrimPrefix(tag, "v"))
}

func readVersionFile(path string) (Version, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return Version{}, fmt.Errorf("read version file: %w", err)
	}
	text := string(data)
	if strings.HasSuffix(text, "\n") {
		text = strings.TrimSuffix(text, "\n")
	}
	if strings.ContainsAny(text, "\r\n") {
		return Version{}, fmt.Errorf("version file must contain exactly one version and an optional final newline")
	}
	return parseVersion(text)
}
