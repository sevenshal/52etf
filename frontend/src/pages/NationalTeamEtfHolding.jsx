import React, { useCallback, useEffect, useState } from 'react';
import { Alert, Card, Col, Empty, Radio, Row, Space, Statistic, Table, Tag, Tooltip, Typography } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import ReactECharts from 'echarts-for-react';
import request from '../utils/request';
import './Market.css';

const { Text } = Typography;
const fmtYi = value => (value === null || value === undefined ? '-' : `${Number(value).toLocaleString('zh-CN', { maximumFractionDigits: 0 })}亿`);
const fmtPct = value => (value === null || value === undefined ? '-' : `${Number(value).toFixed(2)}%`);
const errorMessage = error => error?.response?.data?.detail || error?.message || '加载国家队ETF持仓代理失败';
const GROUP_COLORS = ['#2563eb', '#7c3aed', '#dc2626', '#d97706'];

const ratioOption = (group, color) => {
  const rows = group.history;
  return {
    animation: false,
    tooltip: {
      trigger: 'axis',
      formatter: items => `${items[0]?.axisValueLabel || ''}<br/>${items.map(item => `${item.marker}${item.seriesName}：${item.seriesName === `${group.name}指数收盘价` ? Number(item.value).toLocaleString('zh-CN', { maximumFractionDigits: 2 }) : fmtPct(item.value)}`).join('<br/>')}`,
    },
    legend: { top: 0 },
    grid: { left: 58, right: 58, top: 34, bottom: 52 },
    xAxis: { type: 'category', data: rows.map(row => row.trade_date), boundaryGap: false, axisLabel: { hideOverlap: true } },
    yAxis: [
      { type: 'value', name: '%', splitLine: { lineStyle: { color: '#eef1f6' } } },
      { type: 'value', name: '点', splitLine: { show: false } },
    ],
    dataZoom: [{ type: 'inside' }, { type: 'slider', height: 16, bottom: 12 }],
    series: [
      { name: '核心ETF占流通市值', type: 'line', yAxisIndex: 0, showSymbol: false, data: rows.map(row => row.holding_ratio_pct), areaStyle: { color }, lineStyle: { width: 2.2 }, itemStyle: { color } },
      { name: `${group.name}指数收盘价`, type: 'line', yAxisIndex: 1, showSymbol: false, data: rows.map(row => row.index_close), lineStyle: { width: 1.5 }, itemStyle: { color: '#64748b' } },
    ],
  };
};

const Percentile = ({ value }) => {
  const color = value >= 80 ? 'red' : value >= 50 ? 'orange' : value <= 20 ? 'green' : 'blue';
  return <Tag color={color}>{value === null || value === undefined ? '-' : `${Number(value).toFixed(1)}%`}</Tag>;
};

const NationalTeamEtfHolding = () => {
  const [days, setDays] = useState(1250);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const response = await request.get('/api/market/national-team-etf-holding', { params: { days } });
      setData(response.data); setError('');
    } catch (err) { setError(errorMessage(err)); } finally { setLoading(false); }
  }, [days]);
  useEffect(() => { load(); }, [load]);

  const groups = data?.groups || [];
  const latestDate = groups.map(group => group.latest?.trade_date).filter(Boolean).sort().at(-1);
  const funds = groups.flatMap(group => (group.latest?.funds || []).map(fund => ({ ...fund, group: group.name })));
  const fundColumns = [
    { title: '分组', dataIndex: 'group', key: 'group', width: 88 },
    { title: '核心ETF', dataIndex: 'name', key: 'name' },
    { title: '代码', dataIndex: 'ts_code', key: 'ts_code', width: 105 },
    { title: '估算市值', dataIndex: 'market_value_yi', key: 'market_value_yi', align: 'right', render: fmtYi },
    { title: '组内权重', dataIndex: 'weight_pct', key: 'weight_pct', align: 'right', render: fmtPct },
    { title: '收盘价', dataIndex: 'close', key: 'close', align: 'right', render: value => value === null || value === undefined ? '-' : Number(value).toFixed(3) },
  ];

  return <div className="national-team-holding">
    <div className="market-toolbar">
      <Space wrap>
        <Radio.Group value={days} onChange={event => setDays(event.target.value)} options={[
          { label: '1年', value: 250 }, { label: '3年', value: 750 }, { label: '5年', value: 1250 }, { label: '10年', value: 2500 },
        ]} optionType="button" buttonStyle="solid" />
        <Tooltip title="从本地分析库读取；随A股基础数据与宽基ETF份额同步更新"><ReloadOutlined onClick={load} spin={loading} style={{ cursor: 'pointer' }} /></Tooltip>
        {latestDate && <Text type="secondary">数据截至 {latestDate} · 各组核心ETF齐备</Text>}
      </Space>
    </div>
    {error && <Alert type="warning" showIcon message={error} className="market-alert" description="请先运行“A股基础数据同步”和“宽基ETF份额定向同步”，并回补各组核心ETF的历史份额。" />}
    {groups.length > 0 && <>
      <Alert className="national-team-holding__notice" type="info" showIcon message="国家队ETF持仓占比：观察政策资金配置宽基ETF的规模代理" description="覆盖沪深300、科创50、创业板和红利核心ETF；不代表国家队实际持仓或交易方向。" />
      <Row gutter={[12, 12]} className="national-team-holding__stats">
        {groups.map(group => <Col xs={12} sm={12} lg={6} key={group.key}><Card size="small">
          <Statistic title={`${group.name}核心ETF占比`} value={group.latest?.holding_ratio_pct} precision={2} suffix="%" valueStyle={{ color: GROUP_COLORS[groups.indexOf(group)] }} />
          <Space size={4}><Text type="secondary">5年分位</Text><Percentile value={group.latest?.holding_ratio_pct_percentile_5y} /></Space>
        </Card></Col>)}
      </Row>
      <Row gutter={[12, 12]} className="national-team-holding__charts">
        {groups.map((group, index) => <Col xs={24} lg={12} key={group.key}>
          <Card title={`${group.name}：核心ETF持仓占流通市值`}>
            <ReactECharts option={ratioOption(group, GROUP_COLORS[index])} style={{ height: 350 }} notMerge lazyUpdate />
          </Card>
        </Col>)}
      </Row>
      <Card className="national-team-holding__funds" title="核心基金拆分" extra={<Text type="secondary">按各组最新交易日收盘价估算</Text>}>
        <Table size="small" rowKey={row => `${row.group}-${row.ts_code}`} columns={fundColumns} dataSource={funds} pagination={false} scroll={{ x: 760 }} />
      </Card>
      <Card size="small" className="national-team-holding__method" title="指标说明">
        <Space wrap size={[24, 8]}><Text type="secondary">{data?.methodology?.percentile}</Text></Space>
        <div><Text type="secondary">公式：{data?.methodology?.formula}</Text></div>
        <div><Text type="secondary">口径与限制：{data?.methodology?.note}</Text></div>
      </Card>
    </>}
    {!loading && groups.length === 0 && !error && <Empty description="暂无国家队ETF持仓代理数据" />}
  </div>;
};

export default NationalTeamEtfHolding;
