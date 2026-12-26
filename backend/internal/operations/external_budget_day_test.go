package operations

import (
	"testing"
	"time"
	_ "time/tzdata"

	"qisitv/backend/internal/model"
)

func TestExternalBudgetCountsLocalCalendarDayAcrossReceiptOffsets(t *testing.T) {
	for _, test := range []struct {
		name  string
		month time.Month
		day   int
	}{
		{"Asia/Shanghai", time.January, 1},
		{"Pacific/Kiritimati", time.January, 1},
		{"Pacific/Honolulu", time.December, 31},
		{"America/New_York", time.March, 8},    // 23 hours
		{"America/New_York", time.November, 1}, // 25 hours
	} {
		t.Run(test.name+"/"+test.month.String(), func(t *testing.T) {
			db := openMandateTestDB(t)
			location, err := time.LoadLocation(test.name)
			if err != nil {
				t.Fatal(err)
			}
			start := time.Date(2026, test.month, test.day, 0, 0, 0, 0, location)
			next := start.AddDate(0, 0, 1)
			now := start.Add(12 * time.Hour)
			for _, row := range []struct {
				id, op, status, cost string
				at                   time.Time
			}{
				{"previous", "canvas.media.upscale", "succeeded", "100", start.Add(-time.Nanosecond).UTC()},
				{"first", "canvas.video.smart_erase", "succeeded", "0.85", start.UTC()},
				{"local", "canvas.generation.submit", "succeeded", "1", now},
				{"last", "canvas.generation.regenerate", "succeeded", "0.175", next.Add(-time.Nanosecond).UTC()},
				{"tomorrow", "canvas.video.smart_erase", "succeeded", "100", next.UTC()},
				{"pending", "canvas.media.upscale", "running", "0.25", start.Add(time.Minute).UTC()},
				{"failed", "canvas.generation.submit", "failed", "100", now},
				{"traveler", "canvas.media.upscale", "succeeded", "0.5", next.Add(-time.Second).In(time.FixedZone("UTC+14", 14*3600))},
				{"early", "canvas.video.smart_erase", "succeeded", "0.1", start.In(time.FixedZone("UTC-12", -12*3600))},
			} {
				err := db.Create(&model.AgentOpRecord{
					UserID: "u1", OpID: row.id, Op: row.op, CallerKind: string(CallerExternal),
					Status: row.status, CreatedAt: row.at, ResultJSON: `{"estimatedCny":` + row.cost + `}`,
				}).Error
				if err != nil {
					t.Fatal(err)
				}
			}
			got, err := TodayExternalEstimatedSpendCNY(db, "u1", now)
			if err != nil || got != 2.625 {
				t.Fatalf("completed only: got %v, %v", got, err)
			}
			got, err = externalEstimatedSpend(db, "u1", now, []string{"running", "succeeded"})
			if err != nil || got != 2.875 {
				t.Fatalf("including reserved media: got %v, %v", got, err)
			}
		})
	}
}

func TestExternalBudgetIncludesNewUTCReservationAndRejectsExpiredQuote(t *testing.T) {
	db := openMandateTestDB(t)
	_, err := SetExternalGenerationGuardrail(db, ExternalGenerationGuardrail{DailyBudgetCNY: 1.5})
	if err != nil {
		t.Fatal(err)
	}
	start := time.Date(2026, 1, 1, 0, 0, 0, 0, time.FixedZone("UTC+8", 8*3600))
	now := start.Add(30 * time.Minute)
	for _, id := range []string{"paid", "over", "exact", "late"} {
		at := start.UTC()
		if id == "late" {
			at = at.Add(-time.Second)
		}
		row := model.AgentOpRecord{UserID: "u1", OpID: id, Op: "canvas.video.smart_erase", CallerKind: string(CallerExternal), Status: "running", CreatedAt: at}
		if id == "paid" {
			row.Status = "succeeded"
			row.ResultJSON = `{"estimatedCny":0.85}`
		}
		if err := db.Create(&row).Error; err != nil {
			t.Fatal(err)
		}
	}
	caller := Caller{Kind: CallerExternal, ApprovalMode: ApprovalModeCaller}
	_, err = ReserveExternalQuotedPaidGuardrail(db, "u1", "over", caller, 0.85, now)
	if err == nil || AsError(err).Reason != "external_daily_budget_exceeded" {
		t.Errorf("expected the second 0.85 quote to exceed 1.50, got %v", err)
	}
	_, err = ReserveExternalQuotedPaidGuardrail(db, "u1", "late", caller, 0.2, now)
	if err == nil || AsError(err).Reason != "external_budget_date_changed" {
		t.Errorf("a quote crossing midnight must not escape daily accounting: %v", err)
	}
	if _, err = ReserveExternalQuotedPaidGuardrail(db, "u1", "exact", caller, 0.65, now); err != nil {
		t.Fatalf("exactly at cap after two rolled back reservations: %v", err)
	}
	var n int64
	err = db.Model(&model.AgentOpRecord{}).Where("user_id = ? AND op_id IN ? AND result_json <> ?", "u1", []string{"late", "over"}, "").Count(&n).Error
	if err != nil || n != 0 {
		t.Fatalf("denied quote left a reservation: %d, %v", n, err)
	}
}

func TestExternalBudgetConcurrentMidnightReservationsShareLimit(t *testing.T) {
	db := openMandateTestDB(t)
	if _, err := SetExternalGenerationGuardrail(db, ExternalGenerationGuardrail{DailyBudgetCNY: 1.5}); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 1, 1, 0, 15, 0, 0, time.FixedZone("UTC+8", 8*3600))
	start := make(chan struct{})
	results := make(chan error, 2)
	for _, id := range []string{"left", "right"} {
		row := model.AgentOpRecord{UserID: "u1", OpID: id, Op: "canvas.media.upscale", CallerKind: string(CallerExternal), Status: "running", CreatedAt: now.UTC()}
		if err := db.Create(&row).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, id := range []string{"left", "right"} {
		go func() {
			<-start
			_, err := ReserveExternalQuotedPaidGuardrail(db, "u1", id, Caller{Kind: CallerExternal, ApprovalMode: ApprovalModeCaller}, 0.85, now)
			results <- err
		}()
	}
	close(start)
	allowed, denied := 0, 0
	for range 2 {
		err := <-results
		switch {
		case err == nil:
			allowed++
		case AsError(err).Reason == "external_daily_budget_exceeded":
			denied++
		default:
			t.Errorf("unexpected admission error: %v", err)
		}
	}
	if allowed != 1 || denied != 1 {
		t.Fatalf("allowed=%d, denied=%d", allowed, denied)
	}
	reserved, err := externalEstimatedSpend(db, "u1", now, []string{"running", "succeeded"})
	if err != nil || reserved != 0.85 {
		t.Fatalf("reserved=%v, %v", reserved, err)
	}
}
