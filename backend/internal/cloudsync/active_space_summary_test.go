package cloudsync

import (
	"testing"

	"infinite-canvas/backend/internal/beeftv"
)

func TestActiveSpaceSummarySeparatesPersonalAndTeamBalances(t *testing.T) {
	personal := activeSpaceSummaryFromBeefTV(beeftv.Summary{
		BalanceCNY: "197.53",
		Teams: []beeftv.TeamSpaceSummary{
			{ID: "team_1", Name: "短剧组", Role: "owner", Status: "active", MemberStatus: "active", BalanceCNY: "10.00"},
		},
	})
	if personal.Mode != "personal" || personal.PersonalBalanceCNY != "197.53" || personal.ActiveTeamBalanceCNY != "" {
		t.Fatalf("unexpected personal summary: %+v", personal)
	}

	ownerTeam := activeSpaceSummaryFromBeefTV(beeftv.Summary{
		ActiveTeamID:   "team_1",
		ActiveTeamName: "短剧组",
		BalanceCNY:     "197.53",
		Teams: []beeftv.TeamSpaceSummary{
			{ID: "team_1", Name: "短剧组", Role: "owner", Status: "active", MemberStatus: "active", BalanceCNY: "8.18"},
		},
	})
	if ownerTeam.Mode != "team" || ownerTeam.PersonalBalanceCNY != "197.53" || ownerTeam.ActiveTeamBalanceCNY != "8.18" {
		t.Fatalf("owner team summary must expose separate personalBalanceCny & activeTeamBalanceCny: %+v", ownerTeam)
	}

	limitedMember := activeSpaceSummaryFromBeefTV(beeftv.Summary{
		ActiveTeamID:   "team_2",
		ActiveTeamName: "宣发组",
		BalanceCNY:     "50.00",
		Teams: []beeftv.TeamSpaceSummary{
			{ID: "team_2", Name: "宣发组", Role: "member", Status: "active", MemberStatus: "active", HasLimit: true, RemainingLimitCNY: "42.00"},
		},
	})
	if limitedMember.ActiveTeamBalanceCNY != "" || limitedMember.ActiveTeamRemainingLimitCNY != "42.00" || limitedMember.PersonalBalanceCNY != "50.00" {
		t.Fatalf("regular member summary must expose remaining limit without team balance: %+v", limitedMember)
	}
}
