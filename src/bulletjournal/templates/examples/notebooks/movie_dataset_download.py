import marimo

__generated_with = '0.23.8'
app = marimo.App(width='medium', app_title='Download movie data')

with app.setup:
    import marimo as mo
    import pandas as pd

    from bulletjournal.runtime import artifacts, assets


@app.cell
def _():
    mo.md("""
    # Download movie data

    Download the movie and audience ratings CSVs. The preparation notebooks assign types and annotations.

    **Inputs:** `movies_url` and `ratings_url`, the two CSV URLs.

    **Outputs:** `movies` and `ratings`, two pandas DataFrames.
    """)
    return


@app.cell
def _():
    movies_url = artifacts.pull(
        name='movies_url',
        data_type=str,
        description='URL pointing to the movie dataset in CSV format.',
    )
    ratings_url = artifacts.pull(
        name='ratings_url',
        data_type=str,
        description='URL pointing to the ratings dataset in CSV format.',
    )
    return movies_url, ratings_url


@app.cell
def _(movies_url, ratings_url):
    movie_df = pd.read_csv(movies_url)
    ratings_df = pd.read_csv(ratings_url)
    return movie_df, ratings_df


@app.cell
def _(movie_df, movies_url, ratings_df, ratings_url):
    artifacts.push(
        movie_df,
        name='movies',
        data_type=pd.DataFrame,
        description='Raw movie table.',
    )
    artifacts.push(ratings_df, name='ratings', data_type=pd.DataFrame, description='Raw audience ratings table.')
    md_summary = assets.Markdown(
        f"""## Download

- **Movie source:** [Movies CSV]({movies_url})
- **Ratings source:** [Ratings CSV]({ratings_url})
- **Status:** <span style="color:#3aa85b">**Download complete**</span>

---

## Movie data at a glance

| Download | Rows | Columns |
| --- | ---: | ---: |
| Movies | {len(movie_df):,} | {len(movie_df.columns)} |
| Audience ratings | {len(ratings_df):,} | {len(ratings_df.columns)} |

Compare these raw artifacts with the prepared Datasets. In the prepared artifact preview,
open **Dataset annotations** and hover over the IMDb key or runtime column.
"""
    )
    assets.push(md_summary, name='dataset_summary', title='Movie data downloads')
    return


if __name__ == '__main__':
    from bulletjournal.runtime.standalone import run_notebook_app

    run_notebook_app(app, __file__)
