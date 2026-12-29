import { createClient } from '@supabase/supabase-js';
import { chromium } from 'playwright';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

const HOJE = new Date().toISOString().split('T')[0];

function limparPreco(texto) {
  if (!texto) return null;
  const limpo = texto.replace(/[^\d,]/g, '').replace(',', '.');
  const num = parseFloat(limpo);
  return isNaN(num) ? null : num;
}

async function autoScroll(page) {
  await page.evaluate(async () => {
    await new Promise((resolve) => {
      let totalHeight = 0;
      const distance = 600;
      const maxScrolls = 25;
      let scrolls = 0;

      const timer = setInterval(() => {
        const scrollHeight = document.body.scrollHeight;
        window.scrollBy(0, distance);
        totalHeight += distance;
        scrolls++;

        if (totalHeight >= scrollHeight || scrolls >= maxScrolls) {
          clearInterval(timer);
          window.scrollTo(0, 0);
          resolve();
        }
      }, 300);
    });
  });
}

async function extrairVeiculosDaPagina(page, urlBase) {
  // Espera o carregamento inicial e rola a página para carregar lazy-load
  await page.waitForTimeout(3500);
  await autoScroll(page);
  await page.waitForTimeout(1500);

  // Extração em 2 camadas: seletores comuns + varredura universal por preço + foto
  const veiculos = await page.evaluate((base) => {
    const vistos = new Set();
    const encontrados = [];

    function extrairDoElemento(el, urlForcada = null) {
      const linkEl = el.tagName === 'A' ? el : el.querySelector('a[href]');
      const href = urlForcada || (linkEl ? linkEl.getAttribute('href') : null);
      if (!href || href.startsWith('javascript') || href.startsWith('#') || href.startsWith('tel:') || href.startsWith('mailto:') || href.includes('wa.me') || href.includes('whatsapp')) {
        return;
      }

      let urlAnuncio;
      try {
        urlAnuncio = href.startsWith('http') ? href : new URL(href, base).href;
      } catch {
        return;
      }

      const urlLimpa = urlAnuncio.split('?')[0].split('#')[0];
      // Evita pegar a própria página inicial ou links genéricos de menu
      if (urlLimpa === base.split('?')[0].split('#')[0] || vistos.has(urlLimpa)) return;

      const texto = (el.innerText || '').replace(/\s+/g, ' ').trim();
      if (texto.length < 15) return;

      const precoMatch = texto.match(/R\$\s*[\d\.]+(?:,\d{2})?/);
      if (!precoMatch) return; // garante que é um anúncio real com preço

      const anoMatch = texto.match(/\b(19\d{2}|20\d{2})\b/);
      const img = el.querySelector('img');
      const urlFoto = img ? (img.getAttribute('src') || img.getAttribute('data-src') || img.getAttribute('data-lazy-src')) : null;

      vistos.add(urlLimpa);
      encontrados.push({
        veiculo_key: urlLimpa,
        titulo: texto.split('R$')[0].trim().slice(0, 120),
        ano: anoMatch ? anoMatch[0] : null,
        preco_texto: precoMatch[0],
        url_anuncio: urlAnuncio,
        url_foto: urlFoto
      });
    }

    // Camada 1: seletores clássicos de plataformas automotivas (Autocarro, Revenda Mais, etc.)
    const seletoresClassicos = [
      'a[href*="/veiculo/"]',
      'a[href*="/carro/"]',
      'a[href*="/anuncio/"]',
      'a[href*="/estoque/"]',
      '.card-veiculo',
      '.veiculo-item',
      '.estoque-item',
      '.item-veiculo',
      '.vehicle-card',
      '.car-card'
    ].join(', ');

    document.querySelectorAll(seletoresClassicos).forEach(el => extrairDoElemento(el));

    // Camada 2 (Universal): se achou 3 ou menos, varre TODOS os links <a> da página
    // que tenham um preço (R$) dentro deles ou no card pai imediato
    if (encontrados.length <= 3) {
      document.querySelectorAll('a[href]').forEach(a => {
        const textoLink = (a.innerText || '').trim();
        if (/R\$\s*[\d\.]+/.test(textoLink)) {
          extrairDoElemento(a);
        } else if (a.querySelector('img')) {
          // Às vezes a foto está no <a> e o preço está no elemento pai (card)
          const pai = a.parentElement;
          if (pai && /R\$\s*[\d\.]+/.test(pai.innerText || '')) {
            extrairDoElemento(pai, a.getAttribute('href'));
          }
        }
      });
    }

    return encontrados;
  }, urlBase);

  return veiculos.map(v => {
    const partes = (v.titulo || '').split(' ').filter(Boolean);
    return {
      veiculo_key: v.veiculo_key,
      marca: partes[0] || null,
      modelo: partes.slice(1, 3).join(' ') || v.titulo,
      versao: partes.slice(3).join(' ') || null,
      ano: v.ano,
      preco: limparPreco(v.preco_texto),
      url_anuncio: v.url_anuncio,
      url_foto: v.url_foto
    };
  });
}

async function rodar() {
  const { data: lojas, error } = await supabase
    .from('lojas')
    .select('*')
    .eq('ativo', true);

  if (error) throw error;
  if (!lojas || lojas.length === 0) {
    console.log('Nenhuma loja ativa cadastrada.');
    return;
  }

  const browser = await chromium.launch({ headless: true });

  for (const loja of lojas) {
    console.log(`\n--- Coletando: ${loja.nome} (${loja.url_site}) ---`);
    const page = await browser.newPage({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      viewport: { width: 1280, height: 800 }
    });

    try {
      await page.goto(loja.url_site, { waitUntil: 'domcontentloaded', timeout: 45000 });
      const atuais = await extrairVeiculosDaPagina(page, loja.url_site);
      console.log(`Encontrados ${atuais.length} veículos.`);

      if (atuais.length === 0) {
        await page.close();
        continue;
      }

      // Busca o último estoque salvo antes de hoje
      const { data: ultimoRegistro } = await supabase
        .from('estoque_diario')
        .select('data_coleta')
        .eq('loja_id', loja.id)
        .lt('data_coleta', HOJE)
        .order('data_coleta', { ascending: false })
        .limit(1);

      let anteriores = [];
      if (ultimoRegistro && ultimoRegistro.length > 0) {
        const dataAnt = ultimoRegistro[0].data_coleta;
        const { data } = await supabase
          .from('estoque_diario')
          .select('*')
          .eq('loja_id', loja.id)
          .eq('data_coleta', dataAnt);
        anteriores = data || [];
      }

      // Limpa coleta anterior do mesmo dia (se rodar 2x no mesmo dia)
      await supabase
        .from('estoque_diario')
        .delete()
        .eq('loja_id', loja.id)
        .eq('data_coleta', HOJE);

      // Salva o estoque de hoje
      const linhasHoje = atuais.map(v => ({
        data_coleta: HOJE,
        loja_id: loja.id,
        ...v
      }));
      await supabase.from('estoque_diario').insert(linhasHoje);

      // Se já tinha histórico anterior, calcula ENTROU / SAIU / PRECO_ALTERADO
      if (anteriores.length > 0) {
        const mapAnt = new Map(anteriores.map(a => [a.veiculo_key, a]));
        const mapHoje = new Map(atuais.map(a => [a.veiculo_key, a]));
        const movs = [];

        for (const v of atuais) {
          const ant = mapAnt.get(v.veiculo_key);
          if (!ant) {
            movs.push({
              data_evento: HOJE,
              loja_id: loja.id,
              tipo: 'ENTROU',
              veiculo_key: v.veiculo_key,
              marca: v.marca,
              modelo: v.modelo,
              versao: v.versao,
              ano: v.ano,
              preco_novo: v.preco,
              url_anuncio: v.url_anuncio
            });
          } else if (v.preco && ant.preco && Number(v.preco) !== Number(ant.preco)) {
            movs.push({
              data_evento: HOJE,
              loja_id: loja.id,
              tipo: 'PRECO_ALTERADO',
              veiculo_key: v.veiculo_key,
              marca: v.marca,
              modelo: v.modelo,
              versao: v.versao,
              ano: v.ano,
              preco_anterior: ant.preco,
              preco_novo: v.preco,
              url_anuncio: v.url_anuncio
            });
          }
        }

        for (const a of anteriores) {
          if (!mapHoje.has(a.veiculo_key)) {
            movs.push({
              data_evento: HOJE,
              loja_id: loja.id,
              tipo: 'SAIU',
              veiculo_key: a.veiculo_key,
              marca: a.marca,
              modelo: a.modelo,
              versao: a.versao,
              ano: a.ano,
              preco_anterior: a.preco,
              url_anuncio: a.url_anuncio
            });
          }
        }

        if (movs.length > 0) {
          await supabase.from('movimentacoes').insert(movs);
          console.log(`Registradas ${movs.length} movimentações.`);
        }
      } else {
        console.log('Primeira coleta desta loja (base inicial salva).');
      }
    } catch (err) {
      console.error(`Erro na loja ${loja.nome}:`, err.message);
    }

    await page.close();
  }

  await browser.close();
}

rodar().catch(err => {
  console.error('ERRO DETALHADO:', JSON.stringify(err, null, 2));
  console.error(err);
  process.exit(1);
});
