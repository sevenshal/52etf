"""国家队常用宽基 ETF 资产规模占对应成分股流通市值的代理看板。

基金份额乘二级市场收盘价是可复核的 ETF 市值近似，并非任何主体的实际持仓披露。
标的池与国家队宽基 ETF 成交量观测保持一致；红利组按上证红利和中证红利成分股的
并集计算分母，避免把跟踪不同红利指数的基金强行对应到单一指数。
"""
from __future__ import annotations

from bisect import bisect_left, bisect_right, insort
from collections import deque
from typing import Any, Dict, List, Tuple

from .duckdb_analytics import connect_analytics_db, duckdb_query_dicts, safe_float


YI = 100_000_000.0
PERCENTILE_WINDOW = 1250
HoldingGroup = Tuple[str, str, Tuple[str, ...], Tuple[str, ...], int]

# key, 展示名, 对应指数, 核心 ETF, 最低可用成分股数。
HOLDING_GROUPS: Tuple[HoldingGroup, ...] = (
    ("hs300", "沪深300", ("000300.SH",), ("510300.SH", "510310.SH", "510330.SH", "159919.SZ"), 290),
    ("kc50", "科创50", ("000688.SH",), ("588000.SH", "588080.SH"), 48),
    ("gem", "创业板", ("399006.SZ",), ("159915.SZ", "159952.SZ"), 95),
    ("dividend", "红利", ("000015.SH", "000922.CSI"), ("510880.SH", "515080.SH", "515180.SH"), 100),
)

FUND_NAMES = {
    "510300.SH": "华泰柏瑞沪深300ETF", "510310.SH": "易方达沪深300ETF",
    "510330.SH": "华夏沪深300ETF", "159919.SZ": "嘉实沪深300ETF",
    "588000.SH": "华夏科创50ETF", "588080.SH": "易方达科创板50ETF",
    "159915.SZ": "易方达创业板ETF", "159952.SZ": "广发创业板ETF",
    "510880.SH": "华泰柏瑞红利ETF", "515080.SH": "中证红利ETF",
    "515180.SH": "红利ETF",
}


class NationalTeamHoldingDataError(RuntimeError):
    pass


def _rolling_percentile(rows: List[Dict[str, Any]], field: str) -> None:
    values: List[float] = []
    window = deque()
    for row in rows:
        value = safe_float(row.get(field))
        if value is None:
            row[f"{field}_percentile_5y"] = None
            continue
        insort(values, value)
        window.append(value)
        if len(window) > PERCENTILE_WINDOW:
            values.pop(bisect_left(values, window.popleft()))
        row[f"{field}_percentile_5y"] = round(bisect_right(values, value) / len(values) * 100, 1)


def _load_group_history(group: HoldingGroup) -> List[Dict[str, Any]]:
    _, name, index_codes, symbols, min_components = group
    symbol_placeholders = ", ".join("?" for _ in symbols)
    index_placeholders = ", ".join("?" for _ in index_codes)
    connection = connect_analytics_db()
    try:
        # 每个交易日取可获得的最近一期成分表；多指数红利组对成分股去重后再汇总流通市值。
        rows = duckdb_query_dicts(connection, f"""
            WITH etf_daily AS (
                SELECT s.trade_date, s.ts_code, s.fd_share * 10000.0 * d.close AS fund_market_value_yuan
                FROM a_stock_fund_share s
                INNER JOIN a_stock_fund_daily d USING (ts_code, trade_date)
                WHERE s.ts_code IN ({symbol_placeholders}) AND s.fd_share > 0 AND d.close > 0
            ), etf AS (
                SELECT trade_date, COUNT(DISTINCT ts_code) AS etf_count,
                    SUM(fund_market_value_yuan) AS etf_market_value_yuan
                FROM etf_daily
                GROUP BY trade_date
                HAVING COUNT(DISTINCT ts_code) = {len(symbols)}
            ), latest_weights AS (
                SELECT e.trade_date, w.con_code
                FROM etf e
                JOIN LATERAL (
                    SELECT index_code, MAX(trade_date) AS weight_date
                    FROM a_stock_index_weight
                    WHERE index_code IN ({index_placeholders}) AND trade_date <= e.trade_date
                    GROUP BY index_code
                ) wd ON TRUE
                JOIN a_stock_index_weight w
                    ON w.index_code = wd.index_code AND w.trade_date = wd.weight_date
            ), component_market AS (
                SELECT lw.trade_date, SUM(m.circ_mv) * 10000.0 AS float_market_value_yuan,
                    COUNT(DISTINCT m.ts_code) AS component_count
                FROM (SELECT DISTINCT trade_date, con_code FROM latest_weights) lw
                JOIN a_stock_market_daily m ON m.trade_date = lw.trade_date AND m.ts_code = lw.con_code
                WHERE m.circ_mv > 0
                GROUP BY lw.trade_date
            )
            SELECT e.trade_date, e.etf_count, c.component_count,
                idx.close AS index_close,
                e.etf_market_value_yuan / ? AS etf_market_value_yi,
                c.float_market_value_yuan / ? AS float_market_value_yi,
                e.etf_market_value_yuan / NULLIF(c.float_market_value_yuan, 0) * 100 AS holding_ratio_pct
            FROM etf e
            INNER JOIN component_market c USING (trade_date)
            LEFT JOIN a_stock_index_daily idx
                ON idx.trade_date = e.trade_date AND idx.ts_code = ?
            WHERE c.component_count >= ?
            ORDER BY e.trade_date
        """, [*symbols, *index_codes, YI, YI, index_codes[0], min_components])
    except Exception as exc:  # noqa: BLE001
        raise NationalTeamHoldingDataError(f"{name}核心ETF或指数成分数据尚未同步") from exc
    finally:
        connection.close()
    _rolling_percentile(rows, "holding_ratio_pct")
    return rows


def _load_latest_funds(group: HoldingGroup, trade_date: Any, total_yi: float) -> List[Dict[str, Any]]:
    _, _, _, symbols, _ = group
    placeholders = ", ".join("?" for _ in symbols)
    connection = connect_analytics_db()
    try:
        rows = duckdb_query_dicts(connection, f"""
            SELECT s.ts_code, s.fd_share, d.close,
                s.fd_share * 10000.0 * d.close / ? AS market_value_yi
            FROM a_stock_fund_share s
            INNER JOIN a_stock_fund_daily d USING (ts_code, trade_date)
            WHERE s.trade_date = ? AND s.ts_code IN ({placeholders})
            ORDER BY market_value_yi DESC
        """, [YI, trade_date, *symbols])
    finally:
        connection.close()
    for row in rows:
        row["name"] = FUND_NAMES.get(row["ts_code"], row["ts_code"])
        value = safe_float(row.get("market_value_yi")) or 0
        row["weight_pct"] = round(value / total_yi * 100, 2) if total_yi else None
    return rows


def fetch_national_team_etf_holding(days: int = 1250) -> Dict[str, Any]:
    visible_days = max(20, int(days))
    groups = []
    for group in HOLDING_GROUPS:
        key, name, index_codes, symbols, _ = group
        history = _load_group_history(group)
        if not history:
            raise NationalTeamHoldingDataError(f"暂无完整的{name}核心ETF份额、行情及成分股流通市值数据")
        latest = dict(history[-1])
        latest["funds"] = _load_latest_funds(group, latest["trade_date"], latest["etf_market_value_yi"])
        groups.append({
            "key": key,
            "name": name,
            "index_codes": list(index_codes),
            "display_index_code": index_codes[0],
            "latest": latest,
            "history": history[-visible_days:],
            "basket": [{"symbol": symbol, "name": FUND_NAMES.get(symbol, symbol)} for symbol in symbols],
        })
    return {
        "groups": groups,
        "methodology": {
            "name": "国家队ETF持仓占比",
            "formula": "各组核心ETF份额 × 收盘价之和 ÷ 对应指数成分股流通市值之和",
            "percentile": "各组当前占比在过去1250个有效交易日（约5年）中的百分位，含当日",
            "note": "这是核心宽基ETF资产规模代理，不是国家队或任何机构的实际持仓披露；ETF二级市场价格用于近似基金市值。红利组分母为上证红利与中证红利成分股并集的未调整流通市值。",
        },
    }
