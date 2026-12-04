from datetime import date
from unittest.mock import patch


def test_holding_dashboard_uses_all_core_baskets_and_calculates_percentile():
    from src.core.services import national_team_etf_holding as service

    def history_for(group):
        history = [
            {"trade_date": date(2026, 10, 20), "etf_count": len(group[3]), "component_count": group[4],
             "etf_market_value_yi": 1_000.0, "float_market_value_yi": 100_000.0, "holding_ratio_pct": 1.0},
            {"trade_date": date(2026, 10, 21), "etf_count": len(group[3]), "component_count": group[4],
             "etf_market_value_yi": 1_200.0, "float_market_value_yi": 100_000.0, "holding_ratio_pct": 1.2},
        ]
        service._rolling_percentile(history, "holding_ratio_pct")
        return history

    with patch.object(service, "_load_group_history", side_effect=history_for), patch.object(service, "_load_latest_funds", return_value=[]):
        payload = service.fetch_national_team_etf_holding(days=20)

    assert [group[0] for group in service.HOLDING_GROUPS] == ["hs300", "kc50", "gem", "dividend"]
    assert service.HOLDING_GROUPS[-1][2] == ("000015.SH", "000922.CSI")
    assert payload["groups"][0]["latest"]["holding_ratio_pct"] == 1.2
    assert payload["groups"][0]["latest"]["holding_ratio_pct_percentile_5y"] == 100.0
    assert [group["name"] for group in payload["groups"]] == ["沪深300", "科创50", "创业板", "红利"]
    assert [group["display_index_code"] for group in payload["groups"]] == ["000300.SH", "000688.SH", "399006.SZ", "000015.SH"]
    assert payload["methodology"]["name"] == "国家队ETF持仓占比"


def test_holding_dashboard_requires_data():
    from src.core.services import national_team_etf_holding as service

    with patch.object(service, "_load_group_history", return_value=[]):
        try:
            service.fetch_national_team_etf_holding()
        except service.NationalTeamHoldingDataError:
            pass
        else:
            raise AssertionError("empty history must raise a clear data error")
