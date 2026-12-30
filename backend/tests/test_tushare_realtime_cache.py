import logging
import threading
from unittest.mock import MagicMock, patch

import pandas as pd

from src.core.services import tushare as tushare_module
from src.core.services.tushare import TushareService


def _service_with_pro(pro):
    service = TushareService.__new__(TushareService)
    service.logger = logging.getLogger("test-tushare-realtime-cache")
    service.pro = pro
    service._realtime_cache_lock = threading.RLock()
    service._rt_k_fetch_lock = threading.Lock()
    service._rt_etf_k_fetch_lock = threading.Lock()
    service._rt_k_market_cache = (0.0, None)
    service._rt_etf_sh_market_cache = (0.0, None)
    service._rt_etf_sz_market_cache = (0.0, None)
    service._rt_k_symbol_cache = {}
    service._rt_etf_symbol_cache = {}
    service._rt_k_backoff_until = 0.0
    service._rt_etf_k_backoff_until = 0.0
    service._rt_quota_log_at = {}
    service._rt_k_rate_limiter = MagicMock()
    service._rt_etf_k_rate_limiter = MagicMock()
    service._rt_k_rate_limiter.try_acquire.return_value = (True, 0.0)
    service._rt_etf_k_rate_limiter.try_acquire.return_value = (True, 0.0)
    return service


def _frame(*codes):
    return pd.DataFrame([
        {
            "ts_code": code,
            "close": 10.0,
            "pre_close": 9.5,
            "open": 9.8,
            "high": 10.2,
            "low": 9.7,
            "vol": 1000,
            "amount": 10000,
            "trade_time": "2026-09-29 10:00:00",
            "ask_price1": 10.01,
            "bid_price1": 9.99,
        }
        for code in codes
    ])


def test_full_market_snapshot_serves_later_symbol_queries_without_new_request():
    pro = MagicMock()
    pro.rt_k.return_value = _frame("600000.SH", "000001.SZ")
    service = _service_with_pro(pro)

    market = service.get_a_stock_realtime_market_frame()
    symbol = service.get_a_stock_realtime_rt_k_frame(["600000.SH"])

    assert set(market["ts_code"]) == {"600000.SH", "000001.SZ"}
    assert list(symbol["ts_code"]) == ["600000.SH"]
    assert symbol.iloc[0]["ask_price1"] == 10.01
    pro.rt_k.assert_called_once()


def test_repeated_symbol_query_uses_shared_symbol_cache():
    pro = MagicMock()
    pro.rt_k.return_value = _frame("600000.SH")
    service = _service_with_pro(pro)

    first = service.get_a_stock_realtime_rt_k_frame(["600000.SH"])
    second = service.get_a_stock_realtime_rt_k_frame(["600000.SH"])

    assert not first.empty and not second.empty
    pro.rt_k.assert_called_once()


def test_rate_limit_error_starts_backoff_and_suppresses_follow_up_requests():
    pro = MagicMock()
    pro.rt_k.side_effect = Exception("抱歉，您访问接口(rt_k)频率超限(50次/分钟)")
    service = _service_with_pro(pro)

    first = service.get_a_stock_realtime_market_frame()
    second = service.get_a_stock_realtime_market_frame()

    assert first.empty and second.empty
    assert service._rt_k_backoff_until > 0
    pro.rt_k.assert_called_once()


def test_repeated_etf_query_uses_shared_symbol_cache():
    pro = MagicMock()
    pro.rt_etf_k.return_value = _frame("510300.SH")
    service = _service_with_pro(pro)

    first = service.get_a_stock_realtime_etf_rt_k_frame(["510300.SH"])
    second = service.get_a_stock_realtime_etf_rt_k_frame(["510300.SH"])

    assert not first.empty and not second.empty
    pro.rt_etf_k.assert_called_once()


def test_rt_k_backoff_does_not_block_etf_realtime_channel():
    pro = MagicMock()
    pro.rt_k.side_effect = Exception("抱歉，您访问接口(rt_k)频率超限(50次/分钟)")
    pro.rt_etf_k.return_value = _frame("510300.SH")
    service = _service_with_pro(pro)

    assert service.get_a_stock_realtime_market_frame().empty
    etf = service.get_a_stock_realtime_etf_rt_k_frame(["510300.SH"])

    assert service._rt_k_backoff_until > 0
    assert service._rt_etf_k_backoff_until == 0
    assert list(etf["ts_code"]) == ["510300.SH"]
    pro.rt_etf_k.assert_called_once()


def test_etf_snapshot_merges_many_codes_into_two_wildcard_calls():
    pro = MagicMock()
    pro.rt_etf_k.side_effect = [
        _frame("513500.SH", "513850.SH"),
        _frame("159509.SZ", "159941.SZ"),
    ]
    service = _service_with_pro(pro)
    codes = ["513500.SH", "513850.SH", "159509.SZ", "159941.SZ"]

    first = service.get_a_stock_realtime_etf_rt_k_frame(codes)
    # 第二次查同批代码应全部命中 30s 缓存，不再发请求
    second = service.get_a_stock_realtime_etf_rt_k_frame(codes)

    assert set(first["ts_code"]) == set(codes)
    assert set(second["ts_code"]) == set(codes)
    assert pro.rt_etf_k.call_count == 2
    sh_call = pro.rt_etf_k.call_args_list[0]
    assert sh_call.kwargs["ts_code"] == "5*.SH"
    assert sh_call.kwargs["topic"] == "HQ_FND_TICK"
    sz_call = pro.rt_etf_k.call_args_list[1]
    assert sz_call.kwargs["ts_code"] == "15*.SZ"
    assert "topic" not in sz_call.kwargs
    service._rt_etf_k_rate_limiter.wait.assert_not_called()


def test_etf_snapshot_failure_falls_back_to_batched_explicit_codes():
    pro = MagicMock()

    def _fake_rt_etf_k(ts_code, fields=None, topic=None):
        if "*" in ts_code:
            raise Exception("wildcard not supported")
        requested = ts_code.split(",")
        return _frame(*requested)

    pro.rt_etf_k.side_effect = _fake_rt_etf_k
    service = _service_with_pro(pro)
    codes = ["513500.SH", "159509.SZ"]

    with patch.object(tushare_module, "TUSHARE_RT_K_BATCH_SIZE", 1):
        result = service.get_a_stock_realtime_etf_rt_k_frame(codes)

    assert set(result["ts_code"]) == set(codes)
    # 2 次快照尝试 + 2 个单代码兜底批次
    assert pro.rt_etf_k.call_count == 4


def test_rt_k_batches_codes_and_merges_without_blocking_wait():
    pro = MagicMock()
    pro.rt_k.side_effect = lambda ts_code, fields=None: _frame(*ts_code.split(","))
    service = _service_with_pro(pro)
    codes = [f"60000{i}.SH" for i in range(5)]

    with patch.object(tushare_module, "TUSHARE_RT_K_BATCH_SIZE", 2):
        result = service.get_a_stock_realtime_rt_k_frame(codes)

    assert set(result["ts_code"]) == set(codes)
    assert pro.rt_k.call_count == 3
    batch_sizes = [len(call.kwargs["ts_code"].split(",")) for call in pro.rt_k.call_args_list]
    assert batch_sizes == [2, 2, 1]
    service._rt_k_rate_limiter.wait.assert_not_called()


def test_local_rate_budget_exhaustion_returns_without_calling_tushare():
    pro = MagicMock()
    service = _service_with_pro(pro)
    service._rt_k_rate_limiter.try_acquire.return_value = (False, 20.0)

    result = service.get_a_stock_realtime_rt_k_frame(["600519.SH"])

    assert result.empty
    pro.rt_k.assert_not_called()
    service._rt_k_rate_limiter.wait.assert_not_called()


def test_negative_cache_uses_short_ttl_not_30s_positive_ttl():
    pro = MagicMock()
    service = _service_with_pro(pro)

    # 先缓存一个未命中标的（None 负缓存）
    service._cache_realtime_symbols(["510300.SH"], pd.DataFrame(), etf=True)
    _, missing_short = service._cached_realtime_symbols(["510300.SH"], etf=True)
    assert missing_short == []

    with patch.object(tushare_module, "TUSHARE_RT_NEGATIVE_CACHE_TTL_SECONDS", 0.0):
        _, missing_after_negative_ttl = service._cached_realtime_symbols(["510300.SH"], etf=True)
    # 短 TTL 到期后重新视为 missing，而不是被 30s 正缓存 TTL 压住
    assert missing_after_negative_ttl == ["510300.SH"]


def test_etf_snapshot_cache_hit_does_not_extend_snapshot_ttl():
    pro = MagicMock()
    pro.rt_etf_k.side_effect = [
        _frame("510300.SH", "510500.SH"),
        _frame("510300.SH", "510500.SH"),
    ]
    service = _service_with_pro(pro)
    clock = [1000.0]

    with patch.object(tushare_module, "TUSHARE_RT_K_CACHE_TTL_SECONDS", 10.0), \
            patch.object(tushare_module.time, "monotonic", side_effect=lambda: clock[0]):
        first = service.get_a_stock_realtime_etf_rt_k_frame(["510300.SH"])
        assert list(first["ts_code"]) == ["510300.SH"]
        assert pro.rt_etf_k.call_count == 1

        # 第 6 秒命中缓存，不应刷新快照缓存的基准时间
        clock[0] = 1006.0
        service.get_a_stock_realtime_etf_rt_k_frame(["510500.SH"])
        assert pro.rt_etf_k.call_count == 1

        # 第 12 秒距首次抓取已过 12s > 10s TTL，即使第 6 秒查过也必须重新拉取
        clock[0] = 1012.0
        service.get_a_stock_realtime_etf_rt_k_frame(["510500.SH"])
        assert pro.rt_etf_k.call_count == 2
