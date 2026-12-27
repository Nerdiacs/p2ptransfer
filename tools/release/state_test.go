package main

import (
	"testing"
)

const testSHA = "0123456789abcdef0123456789abcdef01234567"

func managedReleaseFor(version string) release {
	parsed, _ := parseVersion(version)
	return release{
		ID:              int64(parsed.Major*10000 + parsed.Minor*100 + parsed.Patch),
		TagName:         parsed.Tag(),
		TargetCommitish: testSHA,
		Name:            "P2PTransfer " + version,
		Body:            "Notes for " + version + "\n\n" + releaseMarker + "\n",
		HTMLURL:         "https://github.com/example/repo/releases/tag/" + parsed.Tag(),
	}
}

func imageFor(version string, id int64, extraTags ...string) packageVersion {
	var item packageVersion
	item.ID = id
	item.Name = "sha256:" + "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	if version != "" {
		item.Metadata.Container.Tags = append(item.Metadata.Container.Tags, version)
	}
	item.Metadata.Container.Tags = append(item.Metadata.Container.Tags, extraTags...)
	return item
}

func TestDecideFirstRelease(t *testing.T) {
	t.Parallel()
	version, _ := parseVersion("1.0.0")
	decision, err := decideRelease(version, testSHA, nil, nil, tagRef{}, false, "ghcr.io/example/repo")
	if err != nil {
		t.Fatal(err)
	}
	if decision.Action != "resume" || decision.ReleaseState != "absent" || decision.ImageExists {
		t.Fatalf("unexpected decision: %+v", decision)
	}
}

func TestDecideCompleteReleaseSkips(t *testing.T) {
	t.Parallel()
	version, _ := parseVersion("1.0.0")
	releases := []release{managedReleaseFor("1.0.0")}
	versions := []packageVersion{
		imageFor("1.0.0", 10, "latest"),
	}
	ref := tagRef{Ref: "refs/tags/v1.0.0"}
	ref.Object.SHA = testSHA
	ref.Object.Type = "commit"
	decision, err := decideRelease(version, testSHA, releases, versions, ref, true, "ghcr.io/example/repo")
	if err != nil {
		t.Fatal(err)
	}
	if decision.Action != "skip" || !decision.ImageExists || !decision.LatestOK {
		t.Fatalf("unexpected decision: %+v", decision)
	}
}

func TestDecideCompleteReleaseRepairsLatest(t *testing.T) {
	t.Parallel()
	version, _ := parseVersion("1.0.0")
	releases := []release{managedReleaseFor("1.0.0")}
	versions := []packageVersion{
		imageFor("1.0.0", 10),
		imageFor("", 9, "latest"),
	}
	ref := tagRef{Ref: "refs/tags/v1.0.0"}
	ref.Object.SHA = testSHA
	ref.Object.Type = "commit"
	decision, err := decideRelease(version, testSHA, releases, versions, ref, true, "ghcr.io/example/repo")
	if err != nil {
		t.Fatal(err)
	}
	if decision.Action != "resume" || decision.LatestOK {
		t.Fatalf("unexpected decision: %+v", decision)
	}
}

func TestDecideRejectsVersionProblems(t *testing.T) {
	t.Parallel()
	current, _ := parseVersion("1.0.0")
	newer := []release{managedReleaseFor("2.0.0")}
	if _, err := decideRelease(current, testSHA, newer, nil, tagRef{}, false, "image"); err == nil {
		t.Fatal("older unpublished version must be rejected")
	}

	unmanaged := managedReleaseFor("1.0.0")
	unmanaged.Body = "manual release"
	if _, err := decideRelease(current, testSHA, []release{unmanaged}, nil, tagRef{}, false, "image"); err == nil {
		t.Fatal("unmanaged release must not be modified")
	}

	ref := tagRef{Ref: "refs/tags/v1.0.0"}
	ref.Object.SHA = "ffffffffffffffffffffffffffffffffffffffff"
	ref.Object.Type = "commit"
	if _, err := decideRelease(current, testSHA, []release{managedReleaseFor("1.0.0")}, nil, ref, true, "image"); err == nil {
		t.Fatal("tag at another commit must be rejected")
	}
	if _, err := decideRelease(current, testSHA, nil, nil, ref, true, "image"); err == nil {
		t.Fatal("tag without a release must be rejected")
	}
}

func TestDecideSupersededRelease(t *testing.T) {
	t.Parallel()
	current, _ := parseVersion("1.0.0")
	releases := []release{managedReleaseFor("1.0.0"), managedReleaseFor("1.1.0")}
	versions := []packageVersion{
		imageFor("1.0.0", 10),
		imageFor("1.1.0", 11, "latest"),
	}
	ref := tagRef{Ref: "refs/tags/v1.0.0"}
	ref.Object.SHA = testSHA
	ref.Object.Type = "commit"
	decision, err := decideRelease(current, testSHA, releases, versions, ref, true, "image")
	if err != nil {
		t.Fatal(err)
	}
	if decision.Action != "skip" {
		t.Fatalf("superseded complete release must skip: %+v", decision)
	}
	if decision.LatestOK {
		t.Fatal("latest correctly belongs to the newer release")
	}

	if _, err := decideRelease(current, testSHA, releases, []packageVersion{imageFor("1.1.0", 11, "latest")}, ref, true, "image"); err == nil {
		t.Fatal("superseded release without an image must fail")
	}
}

func TestDecideDraftTargetCommit(t *testing.T) {
	t.Parallel()
	current, _ := parseVersion("1.0.0")
	draft := managedReleaseFor("1.0.0")
	draft.Draft = true
	draft.TargetCommitish = "ffffffffffffffffffffffffffffffffffffffff"
	if _, err := decideRelease(current, testSHA, []release{draft}, nil, tagRef{}, false, "image"); err == nil {
		t.Fatal("draft from another commit must be rejected")
	}
}

func TestPlanRetentionKeepsNewestFour(t *testing.T) {
	t.Parallel()
	var releases []release
	var versions []packageVersion
	for i := 1; i <= 6; i++ {
		text := "1." + string(rune('0'+i)) + ".0"
		releases = append(releases, managedReleaseFor(text))
		item := imageFor(text, int64(i))
		if i == 6 {
			item.Metadata.Container.Tags = append(item.Metadata.Container.Tags, "latest")
		}
		versions = append(versions, item)
	}
	plan, err := planRetention(releases, versions, 4)
	if err != nil {
		t.Fatal(err)
	}
	wantKeep := []string{"1.6.0", "1.5.0", "1.4.0", "1.3.0"}
	if len(plan.Keep) != len(wantKeep) {
		t.Fatalf("keep = %v, want %v", plan.Keep, wantKeep)
	}
	for i := range wantKeep {
		if plan.Keep[i] != wantKeep[i] {
			t.Fatalf("keep = %v, want %v", plan.Keep, wantKeep)
		}
	}
	if len(plan.Releases) != 2 || len(plan.PackageVersions) != 2 {
		t.Fatalf("plan = %+v", plan)
	}
}

func TestPlanRetentionRefusesSharedManualTag(t *testing.T) {
	t.Parallel()
	var releases []release
	var versions []packageVersion
	for i := 1; i <= 5; i++ {
		text := "1." + string(rune('0'+i)) + ".0"
		releases = append(releases, managedReleaseFor(text))
		item := imageFor(text, int64(i))
		if i == 1 {
			item.Metadata.Container.Tags = append(item.Metadata.Container.Tags, "legacy")
		}
		if i == 5 {
			item.Metadata.Container.Tags = append(item.Metadata.Container.Tags, "latest")
		}
		versions = append(versions, item)
	}
	if _, err := planRetention(releases, versions, 4); err == nil {
		t.Fatal("image with an unmanaged tag must not be deleted")
	}
}

func TestPlanRetentionIgnoresUnmanagedArtifacts(t *testing.T) {
	t.Parallel()
	manual := release{ID: 90, TagName: "v9.0.0", Body: "manual"}
	manualImage := imageFor("9.0.0", 90)
	plan, err := planRetention([]release{manual, managedReleaseFor("1.0.0")}, []packageVersion{manualImage, imageFor("1.0.0", 1, "latest")}, 4)
	if err != nil {
		t.Fatal(err)
	}
	if len(plan.Releases) != 0 || len(plan.PackageVersions) != 0 || len(plan.Keep) != 1 {
		t.Fatalf("unmanaged artifacts must be untouched: %+v", plan)
	}
}
