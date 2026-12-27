package main

import (
	"fmt"
	"sort"
	"strings"
)

const (
	releaseMarker = "<!-- p2ptransfer-managed-release -->"
	retentionKeep = 4
)

type Decision struct {
	Version       Version
	Image         string
	Action        string
	ImageExists   bool
	LatestOK      bool
	ReleaseState  string
	Highest       string
	ExistingImage *packageVersion
	ExistingDraft *release
}

func (d Decision) Outputs() map[string]string {
	outputs := map[string]string{
		"version":       d.Version.String(),
		"tag":           d.Version.Tag(),
		"image":         d.Image,
		"action":        d.Action,
		"image_exists":  fmt.Sprintf("%t", d.ImageExists),
		"latest_ok":     fmt.Sprintf("%t", d.LatestOK),
		"release_state": d.ReleaseState,
		"highest":       d.Highest,
	}
	return outputs
}

func managedMarkerPresent(body string) bool {
	return strings.Contains(body, releaseMarker)
}

func managedRelease(r release) bool {
	if !managedMarkerPresent(r.Body) {
		return false
	}
	_, err := parseTag(r.TagName)
	return err == nil
}

func findReleaseByTag(releases []release, tag string) *release {
	for i := range releases {
		if releases[i].TagName == tag {
			return &releases[i]
		}
	}
	return nil
}

func findPackageVersionByTag(versions []packageVersion, tag string) (*packageVersion, error) {
	var found *packageVersion
	for i := range versions {
		for _, candidate := range versions[i].Metadata.Container.Tags {
			if candidate != tag {
				continue
			}
			if found != nil && found.ID != versions[i].ID {
				return nil, fmt.Errorf("image tag %q is attached to more than one package version", tag)
			}
			item := versions[i]
			found = &item
		}
	}
	return found, nil
}

func publishedHighest(releases []release) (Version, bool) {
	var highest Version
	found := false
	for _, item := range releases {
		if item.Draft {
			continue
		}
		version, err := parseTag(item.TagName)
		if err != nil {
			continue
		}
		if !found || version.Compare(highest) > 0 {
			highest = version
			found = true
		}
	}
	return highest, found
}

func imageName(owner, repo string) string {
	return "ghcr.io/" + strings.ToLower(owner) + "/" + strings.ToLower(repo)
}

func decideRelease(version Version, sha string, releases []release, versions []packageVersion, ref tagRef, refExists bool, image string) (Decision, error) {
	decision := Decision{
		Version:      version,
		Image:        image,
		ReleaseState: "absent",
		Action:       "resume",
	}
	highest, hasHighest := publishedHighest(releases)
	if hasHighest {
		decision.Highest = highest.String()
	}

	existing := findReleaseByTag(releases, version.Tag())
	if existing != nil {
		if !managedMarkerPresent(existing.Body) {
			return Decision{}, fmt.Errorf("release %s exists but was not created by this release workflow; refusing to modify it", version.Tag())
		}
		if existing.Prerelease {
			return Decision{}, fmt.Errorf("release %s is marked as a prerelease; stable releases only", version.Tag())
		}
		if existing.Draft {
			decision.ReleaseState = "draft"
		} else {
			decision.ReleaseState = "published"
		}
	}

	if refExists {
		if existing == nil {
			return Decision{}, fmt.Errorf("tag %s already exists without a matching managed release; refusing to reuse it", version.Tag())
		}
		if ref.Object.Type != "commit" || ref.Object.SHA != sha {
			return Decision{}, fmt.Errorf("tag %s does not point at the tested commit %s", version.Tag(), sha)
		}
	}
	if existing != nil && !existing.Draft && !refExists {
		return Decision{}, fmt.Errorf("published release %s has no tag reference", version.Tag())
	}

	if existing != nil && existing.Draft {
		if existing.TargetCommitish != sha {
			return Decision{}, fmt.Errorf("draft release %s targets %s, not the tested commit %s", version.Tag(), existing.TargetCommitish, sha)
		}
		if hasHighest && version.Compare(highest) < 0 {
			return Decision{}, fmt.Errorf("draft release %s is older than published release %s; refusing to publish it after a newer release", version.Tag(), highest)
		}
	}

	imageVersion, err := findPackageVersionByTag(versions, version.String())
	if err != nil {
		return Decision{}, err
	}
	latestVersion, err := findPackageVersionByTag(versions, "latest")
	if err != nil {
		return Decision{}, err
	}
	decision.ImageExists = imageVersion != nil
	decision.ExistingImage = imageVersion
	decision.LatestOK = imageVersion != nil && latestVersion != nil && imageVersion.ID == latestVersion.ID

	if existing == nil {
		if hasHighest && version.Compare(highest) < 0 {
			return Decision{}, fmt.Errorf("version %s is older than published release %s; bump VERSION to a newer version", version, highest)
		}
		if hasHighest && version.Compare(highest) == 0 {
			return Decision{}, fmt.Errorf("version %s conflicts with existing published release %s", version, highest)
		}
		return decision, nil
	}

	if !existing.Draft {
		comparison := 0
		if hasHighest {
			comparison = version.Compare(highest)
		}
		if comparison < 0 {
			if !decision.ImageExists {
				return Decision{}, fmt.Errorf("superseded release %s has no matching image and cannot be completed after %s", version.Tag(), highest)
			}
			decision.Action = "skip"
			return decision, nil
		}
		if decision.ImageExists && decision.LatestOK {
			decision.Action = "skip"
		}
		return decision, nil
	}

	if hasHighest && version.Compare(highest) == 0 {
		return Decision{}, fmt.Errorf("draft release %s conflicts with the current published version", version.Tag())
	}
	return decision, nil
}

type retentionPlan struct {
	Keep            []string
	Releases        []release
	PackageVersions []packageVersion
}

func semverSet(releases []release, versions []packageVersion) ([]Version, map[Version]bool, error) {
	seen := make(map[Version]bool)
	managed := make(map[string]bool)
	for _, item := range releases {
		if !managedRelease(item) {
			continue
		}
		version, _ := parseTag(item.TagName)
		seen[version] = true
		managed[version.String()] = true
	}
	for _, item := range versions {
		for _, tag := range item.Metadata.Container.Tags {
			version, err := parseVersion(tag)
			if err != nil {
				continue
			}
			if managed[version.String()] {
				seen[version] = true
			}
		}
	}
	list := make([]Version, 0, len(seen))
	for version := range seen {
		list = append(list, version)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].Compare(list[j]) > 0 })
	return list, seen, nil
}

func planRetention(releases []release, versions []packageVersion, keep int) (retentionPlan, error) {
	if keep < 1 {
		return retentionPlan{}, fmt.Errorf("retention must keep at least one version")
	}
	ordered, _, err := semverSet(releases, versions)
	if err != nil {
		return retentionPlan{}, err
	}
	plan := retentionPlan{}
	keepSet := make(map[Version]bool)
	for i, version := range ordered {
		if i < keep {
			keepSet[version] = true
			plan.Keep = append(plan.Keep, version.String())
		}
	}

	deleteReleases := make(map[Version]bool)
	managedByVersion := make(map[Version]release)
	for _, item := range releases {
		if !managedRelease(item) {
			continue
		}
		version, _ := parseTag(item.TagName)
		managedByVersion[version] = item
		if !keepSet[version] {
			plan.Releases = append(plan.Releases, item)
			deleteReleases[version] = true
		}
	}

	deletePackageVersions := make(map[int64]bool)
	for _, item := range versions {
		tags := item.Metadata.Container.Tags
		if len(tags) == 0 {
			continue
		}
		candidate := false
		for _, tag := range tags {
			version, err := parseVersion(tag)
			if err == nil && deleteReleases[version] {
				candidate = true
				break
			}
		}
		if !candidate {
			continue
		}
		for _, tag := range tags {
			if tag == "latest" {
				return retentionPlan{}, fmt.Errorf("refusing to delete image version %d: latest still points to it", item.ID)
			}
			version, err := parseVersion(tag)
			if err != nil || !deleteReleases[version] {
				return retentionPlan{}, fmt.Errorf("refusing to delete image version %d: tag %q is not managed by the releases being removed", item.ID, tag)
			}
		}
		if !deletePackageVersions[item.ID] {
			deletePackageVersions[item.ID] = true
			plan.PackageVersions = append(plan.PackageVersions, item)
		}
	}
	return plan, nil
}

func packageVersionDigest(item packageVersion) string {
	if strings.HasPrefix(item.Name, "sha256:") {
		return item.Name
	}
	return ""
}
